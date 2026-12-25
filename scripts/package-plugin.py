#!/usr/bin/env python3
"""Packages a provider plugin's release the way Ambra Server installs it.

  package-plugin.py archive <plugin dir> <rust target> <executable> <out dir>
  package-plugin.py release <plugin dir> <out dir>
  package-plugin.py key <out file>

`archive` runs once per platform. `release` then describes every archive in <out dir> in
release.json and signs it with the private key (PEM) in PLUGIN_SIGNING_KEY. `key` makes a new
key pair, and prints the public key that goes in the server's registry. Signing needs OpenSSL 3.
"""
import base64, hashlib, io, json, os, pathlib, subprocess, sys, tarfile, tempfile, zipfile


def openssl(*arguments):
    return subprocess.run(["openssl", *arguments], check=True, stdout=subprocess.PIPE).stdout


def public_key(private):
    # An Ed25519 public key is the last 32 bytes of its DER form.
    return base64.b64encode(openssl("pkey", "-in", private, "-pubout", "-outform", "DER")[-32:]).decode()


def archive(plugin, target, executable, out):
    manifest = json.loads((plugin / "plugin.json").read_text())
    windows = "windows" in target
    files = {"plugin.json": (plugin / "plugin.json").read_bytes()}
    for name in filter(None, [manifest.get("display", {}).get("icon"), "LICENSE", "THIRD-PARTY-NOTICES.md"]):
        if (plugin / name).is_file():
            files[name] = (plugin / name).read_bytes()
        elif name != "THIRD-PARTY-NOTICES.md":
            sys.exit(f"{plugin / name} is missing")
    files[manifest["executable"] + (".exe" if windows else "")] = executable.read_bytes()
    out.mkdir(parents=True, exist_ok=True)
    path = out / f"{manifest['executable']}-{target}{'.zip' if windows else '.tar.gz'}"
    if windows:
        with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as packed:
            for name, data in files.items():
                packed.writestr(name, data)
    else:
        with tarfile.open(path, "w:gz") as packed:
            for name, data in files.items():
                entry = tarfile.TarInfo(name)
                entry.size, entry.mode = len(data), 0o755 if name == manifest["executable"] else 0o644
                packed.addfile(entry, io.BytesIO(data))
    print(path)


def release(plugin, out):
    manifest = json.loads((plugin / "plugin.json").read_text())
    prefix, targets = manifest["executable"] + "-", {}
    for path in sorted(out.glob(prefix + "*")):
        target = path.name[len(prefix):].removesuffix(".tar.gz").removesuffix(".zip")
        data = path.read_bytes()
        targets[target] = {"file": path.name, "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)}
    if not targets:
        sys.exit(f"There are no archives in {out}")
    described = out / "release.json"
    described.write_text(json.dumps({"id": manifest["id"], "version": manifest["version"], "api": manifest["api"], "targets": targets}, indent=2))
    key = os.environ.get("PLUGIN_SIGNING_KEY") or sys.exit("PLUGIN_SIGNING_KEY is not set, and the server installs only signed releases")
    with tempfile.TemporaryDirectory() as folder:
        private = pathlib.Path(folder, "key.pem")
        private.touch(mode=0o600)
        private.write_text(key.strip() + "\n")
        signature = openssl("pkeyutl", "-sign", "-rawin", "-inkey", str(private), "-in", str(described))
        print("signed; public key", public_key(str(private)))
    (out / "release.json.sig").write_text(base64.b64encode(signature).decode())


def key(path):
    if path.exists():
        sys.exit(f"{path} exists; a replaced key would lock out every installed server")
    private = openssl("genpkey", "-algorithm", "ed25519")
    path.touch(mode=0o600)
    path.write_bytes(private)
    print(public_key(str(path)))


if __name__ == "__main__":
    match sys.argv[1:]:
        case ["archive", plugin, target, executable, out]:
            archive(pathlib.Path(plugin), target, pathlib.Path(executable), pathlib.Path(out))
        case ["release", plugin, out]:
            release(pathlib.Path(plugin), pathlib.Path(out))
        case ["key", path]:
            key(pathlib.Path(path))
        case _:
            sys.exit(__doc__)
