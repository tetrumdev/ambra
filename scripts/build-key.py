#!/usr/bin/env python3
"""Prints a key for everything a release is built from, leaving out tests and documents.

A release tried again with only those changed has the same key, and reuses the builds it has.
Anything not known to be a test counts, so a mistake here costs a build, never a wrong one.
"""
import hashlib
import re
import subprocess

IGNORED = re.compile(r"(^|/)tests/|(^|/)tests\.rs$|\.test\.tsx?$|_test\.go$|\.md$|^docs/|^\.github/(?!workflows/release\.yml$)")
# A whole `#[cfg(test)] mod name { ... }` at the start of a line, up to its closing brace there.
TEST_MODULE = re.compile(rb"^#\[cfg\(test\)\]\n(?:pub(?:\([^)\n]*\))? )?mod \w+ \{\n.*?^\}$", re.MULTILINE | re.DOTALL)


def without_tests(source):
    return TEST_MODULE.sub(b"", source.replace(b"\r\n", b"\n"))


def key():
    root = subprocess.check_output(["git", "rev-parse", "--show-toplevel"], text=True).strip()
    digest = hashlib.sha256()
    for entry in subprocess.check_output(["git", "ls-files", "-s", "-z"], cwd=root).decode().split("\0")[:-1]:
        about, path = entry.split("\t", 1)
        if IGNORED.search(path):
            continue
        if path.endswith(".rs"):
            with open(f"{root}/{path}", "rb") as file:
                about = hashlib.sha256(without_tests(file.read())).hexdigest()
        digest.update(f"{about}\t{path}\0".encode())
    return digest.hexdigest()


if __name__ == "__main__":
    print(key())
