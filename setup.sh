#!/usr/bin/env bash
# Meeting Coach – one-time server setup for Ubuntu (AWS Lightsail).
# Run it from the app folder:   bash setup.sh
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVICE=meeting-coach
GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; NC='\033[0m'
say()  { echo -e "${GREEN}==>${NC} $*"; }
warn() { echo -e "${YELLOW}!!${NC} $*"; }
fail() { echo -e "${RED}XX${NC} $*"; exit 1; }

echo
echo "=============================================="
echo "   Meeting Coach – server setup"
echo "=============================================="
echo

# ------------------------------------------------------------ 1. Node.js
need_node=1
if command -v node >/dev/null 2>&1; then
  major=$(node -p 'process.versions.node.split(".")[0]')
  if [ "$major" -ge 18 ]; then need_node=0; say "Node.js $(node -v) found."; fi
fi
if [ "$need_node" -eq 1 ]; then
  say "Installing Node.js 20 (needed by the app)…"
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi

# ------------------------------------------------------------ 2. App packages
say "Installing the app's packages…"
cd "$APP_DIR"
npm install --omit=dev --no-audit --no-fund

# ------------------------------------------------------------ 3. Settings (.env)
ENV_FILE="$APP_DIR/.env"
DOMAIN_FILE="$APP_DIR/.domain"
write_env=1
if [ -f "$ENV_FILE" ]; then
  read -r -p "Settings already exist. Keep them? [Y/n] " keep
  if [[ ! "$keep" =~ ^[Nn] ]]; then write_env=0; fi
fi
if [ "$write_env" -eq 1 ]; then
  echo
  read -r -p "Web address for the app (e.g. coach.sahajapp.co.in): " DOMAIN
  DOMAIN="${DOMAIN#https://}"; DOMAIN="${DOMAIN#http://}"; DOMAIN="${DOMAIN%%/*}"
  [ -n "$DOMAIN" ] || fail "The web address can't be empty."
  while true; do
    read -r -s -p "Choose a password for signing in to the app (at least 10 characters): " PW; echo
    [ "${#PW}" -ge 10 ] && break
    warn "Too short, try again."
  done
  read -r -s -p "Paste your Sarvam API key (hidden as you paste): " SKEY; echo
  read -r -s -p "Paste your Anthropic (Claude) API key (hidden as you paste): " AKEY; echo
  [ -n "$SKEY" ] && [ -n "$AKEY" ] || fail "Both API keys are needed."
  PORT=8095
  while ss -ltn 2>/dev/null | awk '{print $4}' | grep -q ":$PORT\$"; do PORT=$((PORT + 1)); done
  umask 077
  cat > "$ENV_FILE" <<EOF
PORT=$PORT
APP_PASSWORD=$PW
SARVAM_API_KEY=$SKEY
ANTHROPIC_API_KEY=$AKEY
EOF
  echo "$DOMAIN" > "$DOMAIN_FILE"
  chmod 600 "$ENV_FILE"
  say "Settings saved (only you can read the file)."
else
  DOMAIN="$(cat "$DOMAIN_FILE" 2>/dev/null || true)"
  if [ -z "$DOMAIN" ]; then read -r -p "Web address for the app (e.g. coach.sahajapp.co.in): " DOMAIN; echo "$DOMAIN" > "$DOMAIN_FILE"; fi
fi
PORT=$(grep -E '^PORT=' "$ENV_FILE" | cut -d= -f2)

# ------------------------------------------------------------ 4. Run the app as a service (starts automatically after reboot)
say "Creating the background service…"
NODE_BIN="$(command -v node)"
sudo tee /etc/systemd/system/$SERVICE.service >/dev/null <<EOF
[Unit]
Description=Meeting Coach
After=network-online.target

[Service]
User=$USER
WorkingDirectory=$APP_DIR
ExecStart=$NODE_BIN server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable "$SERVICE" >/dev/null 2>&1
sudo systemctl restart "$SERVICE"
sleep 3
if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null; then
  say "The app is running on port $PORT."
else
  sudo journalctl -u "$SERVICE" -n 20 --no-pager || true
  fail "The app did not start. The lines above show why; send them to Claude."
fi

# ------------------------------------------------------------ 5. Connect the web address (nginx)
if ! command -v nginx >/dev/null 2>&1; then
  warn "nginx is not installed on this server, so I can't connect $DOMAIN automatically."
  warn "The app itself is running on port $PORT. Send Claude the output of this command:"
  echo "    sudo ss -ltnp | grep -E ':80 |:443 '"
  exit 0
fi

if [ -d /etc/nginx/sites-available ]; then
  CONF=/etc/nginx/sites-available/$SERVICE; LINK=/etc/nginx/sites-enabled/$SERVICE
else
  CONF=/etc/nginx/conf.d/$SERVICE.conf; LINK=""
fi

# Copy the HTTPS approach your existing daylog site uses.
REF=$(sudo grep -Rlsi "daylog" /etc/nginx/sites-enabled/ /etc/nginx/conf.d/ 2>/dev/null | head -1 || true)
[ -z "$REF" ] && REF=$(sudo grep -RlsE "listen\s+443" /etc/nginx/sites-enabled/ /etc/nginx/conf.d/ 2>/dev/null | head -1 || true)
CERT=""; KEY=""; MODE="http"
if [ -n "$REF" ] && sudo grep -qE "listen\s+443" "$REF"; then
  CERT=$(sudo grep -m1 -E "^\s*ssl_certificate\s" "$REF" | awk '{print $2}' | tr -d ';')
  KEY=$(sudo grep -m1 -E "^\s*ssl_certificate_key\s" "$REF" | awk '{print $2}' | tr -d ';')
  if [[ "$CERT" == *letsencrypt* ]]; then MODE="letsencrypt"; elif [ -n "$CERT" ] && [ -n "$KEY" ]; then MODE="origin"; fi
fi
say "Existing site checked (${REF:-none found}); HTTPS method: $MODE."

LOCATION="    client_max_body_size 1m;
    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection \"upgrade\";
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }"

if [ "$MODE" = "origin" ]; then
  sudo tee "$CONF" >/dev/null <<EOF
server {
    listen 443 ssl;
    server_name $DOMAIN;
    ssl_certificate $CERT;
    ssl_certificate_key $KEY;
$LOCATION
}
server {
    listen 80;
    server_name $DOMAIN;
$LOCATION
}
EOF
else
  sudo tee "$CONF" >/dev/null <<EOF
server {
    listen 80;
    server_name $DOMAIN;
$LOCATION
}
EOF
fi
[ -n "$LINK" ] && sudo ln -sf "$CONF" "$LINK"
sudo nginx -t || fail "nginx rejected the new site. Send the lines above to Claude."
sudo systemctl reload nginx

if [ "$MODE" = "letsencrypt" ]; then
  if command -v certbot >/dev/null 2>&1; then
    say "Getting an HTTPS certificate for $DOMAIN…"
    sudo certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos --redirect \
      || warn "certbot could not get a certificate yet. Check the Cloudflare DNS record, wait 5 minutes and run: sudo certbot --nginx -d $DOMAIN"
  else
    warn "Your daylog site uses Let's Encrypt but certbot isn't installed. Send this message to Claude."
  fi
fi

echo
echo "=============================================="
say "Done. Open:  https://$DOMAIN"
echo "    (If it doesn't open yet, check the Cloudflare DNS record for '${DOMAIN%%.*}' and wait a few minutes.)"
echo "=============================================="
