#!/usr/bin/env bash
# Meeting Coach – install the latest version from GitHub and restart.
# Run it from the app folder:   bash update.sh
set -euo pipefail
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$APP_DIR"
echo "==> Downloading the latest version…"
git pull --ff-only
echo "==> Installing packages…"
npm install --omit=dev --no-audit --no-fund
echo "==> Restarting…"
sudo systemctl restart meeting-coach
sleep 3
PORT=$(grep -E '^PORT=' .env | cut -d= -f2)
if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null; then
  echo "==> Updated and running. In the browser press Ctrl + F5 to load the new version."
else
  sudo journalctl -u meeting-coach -n 30 --no-pager
  echo "XX The app did not start. Send the lines above to Claude."
  exit 1
fi
