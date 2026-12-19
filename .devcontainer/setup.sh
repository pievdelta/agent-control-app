#!/usr/bin/env bash
# Installs the libraries the desktop app needs to build on Linux.
set -euo pipefail
sudo apt-get update
sudo apt-get install -y --no-install-recommends \
  libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev libssl-dev
if [ -f package.json ]; then npm ci; fi
