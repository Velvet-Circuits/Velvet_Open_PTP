#!/usr/bin/env bash
# Explicit opt-in; permit ptp4l to reply to Velvet's private PMC socket.
set -euo pipefail
if [[ "$EUID" -ne 0 ]]; then echo "Run via sudo bash $0" >&2; exit 1; fi
if [[ $# -ne 0 ]]; then echo "Usage: sudo bash $0" >&2; exit 1; fi
profile=/etc/apparmor.d/usr.sbin.ptp4l
local_rules=/etc/apparmor.d/local/usr.sbin.ptp4l
rule='  /run/velvet-open-ptp/p-*/c r,'
if [[ ! -f "$profile" ]] || ! command -v apparmor_parser >/dev/null; then
  echo "Expected Ubuntu AppArmor profile/parser not found. Inspect your installed profile manually." >&2; exit 1
fi
if ! grep -Eq '^[[:space:]]*#?include([[:space:]]+if[[:space:]]+exists)?[[:space:]]+<local/usr\.sbin\.ptp4l>' "$profile"; then
  echo "Profile does not include the expected local override. No changes made." >&2; exit 1
fi
if [[ -L "$local_rules" ]]; then echo "Local override is a symlink; no changes made." >&2; exit 1; fi
install -d -m 0755 /etc/apparmor.d/local
backup="$(mktemp)"
trap 'rm -f -- "$backup"' EXIT
existed=0
if [[ -f "$local_rules" ]]; then cp -a -- "$local_rules" "$backup"; existed=1; fi
if ! grep -Fxq "$rule" "$local_rules" 2>/dev/null; then
  printf '\n# Velvet Open PTP: allow only replies to its private read-only PMC client\n%s\n' "$rule" >> "$local_rules"
fi
if ! apparmor_parser -r -T "$profile"; then
  if [[ "$existed" -eq 1 ]]; then cp -a -- "$backup" "$local_rules"; else rm -f -- "$local_rules"; fi
  echo "AppArmor reload failed; previous local override restored. Inspect the error." >&2; exit 1
fi
echo "AppArmor profile reloaded. ptp4l has not been restarted."
echo "The dashboard should receive management replies on its next polling cycle."
