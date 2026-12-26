#!/usr/bin/env bash
# Sets up all five AMBRA repositories side by side for work that crosses them:
#
#   scripts/workspace.sh [folder]     default: the folder this repository is in
#
# Clones what's missing, never touches what's there, and makes every repository build against the
# neighbouring checkouts instead of the commits it is pinned to. Remove <folder>/.cargo/config.toml
# to go back to the pinned commits.
set -euo pipefail

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
workspace=${1:-$(dirname -- "$root")}
mkdir -p "$workspace"
workspace=$(CDPATH= cd -- "$workspace" && pwd)
host=${AMBRA_GIT_BASE:-https://github.com/tetrumdev}

for name in ambra ambra-server ambra-qobuz ambra-tidal ambra-spotify; do
  if [[ -e "$workspace/$name" ]]; then
    echo "$name: already there"
  else
    git clone "$host/$name.git" "$workspace/$name"
  fi
done

config="$workspace/.cargo/config.toml"
if [[ -e "$config" ]] && ! grep -q "Written by ambra/scripts/workspace.sh" "$config"; then
  echo "$config exists and isn't this script's; add the patches in it yourself." >&2
  exit 1
fi
mkdir -p "$workspace/.cargo"
{
  echo "# Written by ambra/scripts/workspace.sh: build against the checkouts beside each other."
  echo '[patch."https://github.com/tetrumdev/ambra-server"]'
  for crate in "$workspace"/ambra-server/crates/*/Cargo.toml; do
    folder=$(dirname -- "$crate")
    echo "$(basename -- "$folder") = { path = \"$folder\" }"
  done
} > "$config"

# `ambra serve` finds these and rebuilt plugins without installing them.
cat > "$workspace/build-plugins.sh" <<'SCRIPT'
#!/usr/bin/env bash
# Builds every provider beside this script, and says how to run the server with them.
set -euo pipefail
cd -- "$(dirname -- "$0")"
folders=()
for name in qobuz tidal spotify; do
  repository="$PWD/ambra-$name"
  [[ -f "$repository/plugin.json" ]] || continue
  (cd "$repository" && cargo build)
  unpacked="$repository/target/plugin"
  mkdir -p "$unpacked"
  cp "$repository/plugin.json" "$repository/icon.svg" "$repository/target/debug/ambra-$name" "$unpacked/"
  folders+=("$unpacked")
done
path=$(IFS=:; echo "${folders[*]}")
echo
echo "AMBRA_PLUGIN_PATH=\"$path\" cargo run --manifest-path \"$PWD/ambra-server/server/Cargo.toml\" -- serve"
SCRIPT
chmod +x "$workspace/build-plugins.sh"

if command -v orca >/dev/null; then
  echo "Orca: add each folder in $workspace as a project (orca repo add --path <folder>)."
fi
echo "Ready in $workspace. Every repository now builds against its neighbours; ./build-plugins.sh builds the providers."
