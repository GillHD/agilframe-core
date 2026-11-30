#!/bin/bash
set -euo pipefail

if [[ -z "${EGRESS_CONFIG_BODY:-}" || -n "${EGRESS_CONFIG_FILE:-}" ]]; then
  echo 'Use this entrypoint with docker-compose.lab.yml and its inline configuration.' >&2
  exit 1
fi

root=/run/agil-chromium
install -d "$root/fonts" "$root/font-cache"
cp /usr/share/fonts/truetype/dejavu/DejaVuSans.ttf "$root/fonts/"
cat > "$root/fonts.conf" <<'XML'
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <dir>/run/agil-chromium/fonts</dir>
  <cachedir>/run/agil-chromium/font-cache</cachedir>
</fontconfig>
XML
export FONTCONFIG_FILE="$root/fonts.conf"
export XDG_CACHE_HOME=/tmp/agil-chromium-cache
fc-cache "$root/fonts"

# The lab's template and SFU use loopback HTTP and WebSocket.
EGRESS_CONFIG_BODY+=$'\ninsecure: true\nenable_template_sdk: false\nchrome_flags:\n  no-first-run: true\n  no-default-browser-check: true\n  disable-gpu: true\n'
export EGRESS_CONFIG_BODY
exec /tini -- /entrypoint.sh
