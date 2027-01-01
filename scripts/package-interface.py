#!/usr/bin/env python3
"""Packs desktop/dist as an interface update, signed with the updater's key.

Usage: package-interface.py <build> <output folder>
Writes interface-<build>.bin and the interface.json that announces it, as
desktop/src-tauri/src/interface_update.rs reads them. Like `tauri build`, signing takes its key from
TAURI_SIGNING_PRIVATE_KEY and TAURI_SIGNING_PRIVATE_KEY_PASSWORD.
"""
import io
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile

DESKTOP = Path(__file__).resolve().parent.parent / "desktop"


def pack(dist, version, build):
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w") as archive:
        def add(name, content):
            entry = tarfile.TarInfo(name)
            entry.size = len(content)
            archive.addfile(entry, io.BytesIO(content))

        add("interface.json", json.dumps({"app": version, "build": build}).encode())
        for path in sorted(dist.rglob("*")):
            if path.is_file():
                add(path.relative_to(dist).as_posix(), path.read_bytes())
    return data.getvalue()


def main(build, output, dist=DESKTOP / "dist"):
    if not (dist / "index.html").is_file():
        sys.exit("Build the interface first: bun run build")
    version = json.loads((DESKTOP / "package.json").read_text(encoding="utf-8"))["version"]
    output.mkdir(parents=True, exist_ok=True)
    unsigned = output / f"interface-{build}.tar"
    unsigned.write_bytes(pack(dist, version, build))
    signer = [shutil.which("bun") or "bun", "run", "tauri", "signer", "sign", "--app-version", version, str(unsigned.resolve())]
    subprocess.run(signer, cwd=DESKTOP, check=True, stdout=subprocess.DEVNULL)
    signature = output / f"{unsigned.name}.sig"
    (output / f"interface-{build}.bin").write_bytes(signature.read_bytes().strip() + b"\n" + unsigned.read_bytes())
    signature.unlink()
    unsigned.unlink()
    (output / "interface.json").write_text(json.dumps({"build": build}), encoding="utf-8")


if __name__ == "__main__":
    main(int(sys.argv[1]), Path(sys.argv[2]), *map(Path, sys.argv[3:]))
