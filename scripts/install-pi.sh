#!/usr/bin/env bash
# Installs M1 as an always-on systemd --user service on a Raspberry Pi (or any Linux box with systemd).
# No sudo required (uses a user service + linger). Re-run it any time to update the code.
#
#   ./scripts/install-pi.sh                 install/update into ~/discord-agent
#   APP_DIR=/opt/m1 ./scripts/install-pi.sh custom location
#
set -euo pipefail

SERVICE_NAME="m1-discord-agent"
APP_DIR="${APP_DIR:-$HOME/discord-agent}"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.bun/bin:$PATH"

say() { printf '\033[36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!!\033[0m %s\n' "$*"; }
die() { printf '\033[31mxx\033[0m %s\n' "$*" >&2; exit 1; }

command -v systemctl >/dev/null 2>&1 || die "systemd is required (systemctl not found)."
command -v curl >/dev/null 2>&1 || die "curl is required."

# ------------------------------------------------------------------ Bun runtime
if ! command -v bun >/dev/null 2>&1; then
  say "Installing Bun (fast TypeScript runtime)..."
  curl -fsSL https://bun.sh/install | bash
  export PATH="$HOME/.bun/bin:$PATH"
fi
BUN_BIN="$(command -v bun)"
say "Bun: $("$BUN_BIN" --version) at $BUN_BIN"

# ---------------------------------------------------------------- copy project
say "Installing project into $APP_DIR"
mkdir -p "$APP_DIR/data"
if [ "$SRC_DIR" != "$APP_DIR" ]; then
  ( cd "$SRC_DIR" && tar \
      --exclude=node_modules --exclude=data --exclude=.env --exclude='*.log' \
      -cf - . ) | ( cd "$APP_DIR" && tar -xf - )
fi
cd "$APP_DIR"
say "Installing dependencies..."
"$BUN_BIN" install --production 2>&1 | tail -n 3

# --------------------------------------------------------------------- secrets
if [ ! -f "$APP_DIR/.env" ]; then
  cp .env.example .env
  chmod 600 .env
  warn "Created $APP_DIR/.env from the template."
  warn "Fill in DISCORD_TOKEN, DISCORD_OWNER_ID and OPENCODE_API_KEY, then run this script again."
  exit 0
fi
chmod 600 .env
missing=""
grep -q '^DISCORD_TOKEN=.\+' .env || missing="$missing DISCORD_TOKEN"
grep -q '^OPENCODE_API_KEY=.\+' .env || missing="$missing OPENCODE_API_KEY"
if [ -n "$missing" ]; then
  warn "These values are still empty in $APP_DIR/.env:$missing — fill them in and re-run."
  exit 0
fi

# -------------------------------------------------------------- browser check
BROWSER_BIN="${BROWSER_EXECUTABLE:-$(grep -E '^BROWSER_EXECUTABLE=' "$APP_DIR/.env" 2>/dev/null | tail -n 1 | cut -d= -f2- | tr -d '\r')}"
if [ -z "$BROWSER_BIN" ]; then
  for candidate in /usr/bin/chromium /usr/bin/chromium-browser /usr/bin/google-chrome /usr/bin/google-chrome-stable; do
    if [ -x "$candidate" ]; then BROWSER_BIN="$candidate"; break; fi
  done
fi
if [ -n "$BROWSER_BIN" ] && [ -x "$BROWSER_BIN" ]; then
  say "Browser: Chromium at $BROWSER_BIN"
else
  warn "Chromium not found. M1's own browser needs it: sudo apt-get install -y chromium (or set BROWSER_EXECUTABLE in $APP_DIR/.env)."
fi

# ------------------------------------------------------------- systemd --user
say "Writing systemd user unit"
UNIT_DIR="$HOME/.config/systemd/user"
mkdir -p "$UNIT_DIR"
sed -e "s|__APP_DIR__|$APP_DIR|g" -e "s|__BUN_BIN__|$BUN_BIN|g" \
  "$APP_DIR/deploy/m1-discord-agent.service.template" > "$UNIT_DIR/$SERVICE_NAME.service"

say "Enabling and (re)starting the service"
systemctl --user daemon-reload
systemctl --user enable "$SERVICE_NAME" >/dev/null 2>&1 || true
systemctl --user restart "$SERVICE_NAME"

if command -v loginctl >/dev/null 2>&1; then
  loginctl enable-linger "$USER" >/dev/null 2>&1 || warn "Could not enable linger; enable it manually so M1 starts at boot: sudo loginctl enable-linger $USER"
fi

sleep 2
say "Service status"
systemctl --user --no-pager --lines=8 status "$SERVICE_NAME" || true

cat <<EOF

M1 is installed as the user service '$SERVICE_NAME'.

  Status:    systemctl --user status $SERVICE_NAME
  Logs:      journalctl --user -u $SERVICE_NAME -f     (or: tail -f $APP_DIR/data/m1.log)
  Restart:   systemctl --user restart $SERVICE_NAME
  Stop:      systemctl --user stop $SERVICE_NAME
  Health:    curl -s http://127.0.0.1:\$(grep '^HEALTH_PORT=' $APP_DIR/.env | cut -d= -f2)/health
  Update:    re-run this installer from the updated project directory.
EOF
