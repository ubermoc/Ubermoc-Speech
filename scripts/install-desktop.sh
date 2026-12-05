#!/usr/bin/env bash
# Copyright (c) 2026 ubermoc. All rights reserved.
# Proprietary and confidential. See the LICENSE file.
# Install Ubermoc Speech as a Linux desktop service that starts when you log in.
# Run it from a checkout, or from an unpacked release zip. No root needed.
set -euo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"
APP="${UBERMOC_INSTALL_DIR:-$HOME/.local/opt/ubermoc-speech}"
UNIT_DIR="$HOME/.config/systemd/user"
PORT="${UBERMOC_UI_PORT:-8177}"

for need in python3 systemctl; do
  command -v "$need" >/dev/null || { echo "missing: $need" >&2; exit 1; }
done
command -v parecord >/dev/null || command -v pw-record >/dev/null \
  || echo "warning: no parecord/pw-record found; install pipewire-utils or pulseaudio-utils to record."

# Stop an older copy first so its files can be replaced.
systemctl --user stop ubermoc-speech.service 2>/dev/null || true

mkdir -p "$APP"
for item in main.py py_modules bin desktop VERSION BUILD plugin.json LICENSE THIRD_PARTY.md; do
  [ -e "$SRC/$item" ] || continue
  rm -rf "$APP/$item"
  cp -a "$SRC/$item" "$APP/$item"
done
find "$APP" -name __pycache__ -type d -prune -exec rm -rf {} +
chmod +x "$APP"/bin/*-server

mkdir -p "$UNIT_DIR"
sed "s|@APP_DIR@|$APP|g" "$SRC/desktop/ubermoc-speech.service" > "$UNIT_DIR/ubermoc-speech.service"

mkdir -p "$HOME/.local/share/applications"
cat > "$HOME/.local/share/applications/ubermoc-speech.desktop" <<DESK
[Desktop Entry]
Type=Application
Name=Ubermoc Speech
Comment=Hold-to-talk speech to text settings
Exec=xdg-open http://127.0.0.1:$PORT
Icon=audio-input-microphone
Categories=Utility;AudioVideo;
DESK

systemctl --user daemon-reload
systemctl --user enable --now ubermoc-speech.service

echo
echo "Installed to $APP and started. It will start every time you log in."
echo "Settings page: http://127.0.0.1:$PORT   (or search 'Ubermoc Speech' in your app menu)"
echo "Logs:          journalctl --user -u ubermoc-speech -f"

# Reading the activator needs /dev/input, and typing needs /dev/uinput.
miss=0
[ -w /dev/uinput ] || { echo "note: /dev/uinput is not writable by you, so typing will not work."; miss=1; }
ls /dev/input/event* >/dev/null 2>&1 && ! [ -r "$(ls /dev/input/event* | head -1)" ] \
  && { echo "note: /dev/input is not readable by you, so the activator will not work."; miss=1; }
if [ "$miss" = 1 ]; then
  echo "  Fix: sudo usermod -aG input \$USER   and a udev rule for uinput:"
  echo "       echo 'KERNEL==\"uinput\", GROUP=\"input\", MODE=\"0660\", OPTIONS+=\"static_node=uinput\"' | sudo tee /etc/udev/rules.d/60-ubermoc-uinput.rules"
  echo "  then log out and back in. (Fedora Atomic: copy the input group into /etc/group first.)"
fi
