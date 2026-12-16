#!/usr/bin/env python3
"""Inspect built client bundles, including installer contents; never infer from configuration."""
from pathlib import Path
import subprocess
import sys
import zipfile

blocked_names = ("ambra-server", "soloist", "vbcable", "vbaudio_cable", "vbmmecable")
ambra_names = ("ambra", "ambra.exe")
# The desktop executable shares the CLI's name on Windows. Only the server answers with this
# message; route paths don't work as a marker, since the desktop calls server routes to manage it.
server_route = b"That device hasn't reported its playback yet"
root = Path(sys.argv[1]).resolve()
if not root.exists():
    raise SystemExit(f"Package output missing: {root}")
files = list(root.rglob("*")) if root.is_dir() else [root]
for path in files:
    if not path.is_file():
        continue
    name = path.name.lower()
    if name.startswith(blocked_names) or (name in ambra_names and server_route in path.read_bytes()):
        raise SystemExit(f"Server, Soloist, or virtual audio driver found in client distribution: {path}")
apps = [root] if root.suffix == ".app" else [path for path in files if path.suffix == ".app"]
installers = [path for path in files if path.suffix.lower() in (".exe", ".msi")]
mobile = [path for path in files if path.suffix.lower() in (".apk", ".aab", ".ipa")]
for package in mobile:
    with zipfile.ZipFile(package) as archive:
        for member in archive.namelist():
            name = Path(member).name.lower()
            if name.startswith(blocked_names) or (name in ambra_names and server_route in archive.read(member)):
                raise SystemExit(f"Server, Soloist, or virtual audio driver found inside {package}: {member}")
if not apps and not installers and not mobile:
    raise SystemExit("No built desktop application or installer found")
for installer in installers:
    listing = subprocess.check_output(["7z", "l", str(installer)], text=True)
    if any(name in listing.lower() for name in blocked_names):
        raise SystemExit(f"Server, Soloist, or virtual audio driver found inside {installer}")
    if "ambra.exe" in listing.lower():
        binaries = subprocess.check_output(["7z", "x", "-so", "-ssc-", str(installer), "-ir!ambra.exe"])
        if server_route in binaries:
            raise SystemExit(f"Ambra server found inside {installer}")
print(f"PASS inspected {len(apps)} app bundle(s), {len(installers)} installer(s); {len(mobile)} mobile package(s); no server, Soloist, or virtual audio driver")
