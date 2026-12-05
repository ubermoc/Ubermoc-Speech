#!/usr/bin/env bash
# Copyright (c) 2026 ubermoc. All rights reserved.
# Proprietary and confidential. See the LICENSE file.
# Remove the desktop service. Models and settings in ~/.local/share/ubermoc-speech are kept.
set -euo pipefail
APP="${UBERMOC_INSTALL_DIR:-$HOME/.local/opt/ubermoc-speech}"
systemctl --user disable --now ubermoc-speech.service 2>/dev/null || true
rm -f "$HOME/.config/systemd/user/ubermoc-speech.service" "$HOME/.local/share/applications/ubermoc-speech.desktop"
rm -rf "$APP"
systemctl --user daemon-reload
echo "Removed. Your models and settings were kept in ~/.local/share/ubermoc-speech (delete it to remove them)."
