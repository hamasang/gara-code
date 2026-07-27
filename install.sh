#!/usr/bin/env bash
#
# Gara installer / updater (macOS / Linux)
#
# Usage: clone the repo, then run:
#   bash install.sh
#
# Requirements: git, Node.js (>=20), and an SSH key registered on GitHub.
# Installs the 'release' branch as a tarball (same as 'gara update') to avoid broken symlinks.

set -euo pipefail

repo="https://github.com/hamasang/gara-code.git"
branch="release"

need() {
  command -v "$1" >/dev/null 2>&1 || { echo "Error: '$1' not found. Please install it first." >&2; exit 1; }
}
need git
need node
need npm

# Node.js >= 20 required
node_major="$(node -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/')"
if [ -z "$node_major" ] || [ "$node_major" -lt 20 ]; then
  echo "Error: Node.js >= 20 is required (current: $(node -v 2>/dev/null || echo none))." >&2
  echo "Install a newer Node via nvm (recommended; also avoids global-install permission issues):" >&2
  echo "  curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash" >&2
  echo "  export NVM_DIR=\"\$HOME/.nvm\"; . \"\$NVM_DIR/nvm.sh\"; nvm install 20" >&2
  exit 1
fi

tmp="$(mktemp -d)"
cleanup() { rm -rf "$tmp"; }
trap cleanup EXIT

echo ""
echo "Installing Gara: fetching '$branch' branch..."
if ! git clone --quiet --depth 1 --branch "$branch" "$repo" "$tmp"; then
  echo "Error: git clone failed - check your network access and repository URL" >&2
  exit 1
fi

cd "$tmp"
echo "Packaging (npm pack)..."
npm pack --silent >/dev/null
tgz="$(ls -1 ./*.tgz 2>/dev/null | head -n 1)"
[ -n "$tgz" ] || { echo "Error: failed to create tarball (.tgz)" >&2; exit 1; }

echo "Installing globally (npm install -g)..."
if ! npm install -g "$tgz"; then
  echo "" >&2
  echo "Error: 'npm install -g' failed." >&2
  echo "If this is a permission error (EACCES on /usr/local), the cleanest fix is nvm (installs Node under your home dir)," >&2
  echo "or set a user-level npm prefix:" >&2
  echo "  npm config set prefix \"\$HOME/.npm-global\" && export PATH=\"\$HOME/.npm-global/bin:\$PATH\"" >&2
  exit 1
fi

echo ""
echo "Done!"
echo "Open a new terminal and run 'gara'. (First run shows the setup wizard.)"
echo "To update later, just run 'gara update'."
