#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Explicit privileged installation. Never enables or starts the clock engine.
set -euo pipefail
die(){ echo "ERROR: $*" >&2; exit 1; }
[[ $EUID == 0 && $# == 2 ]] || die 'Run via the regular-user install.sh --managed.'
user="$1"
node="$2"
[[ "$user" == "${SUDO_USER:-}" && "$user" =~ ^[a-zA-Z_][a-zA-Z0-9_-]*$ && "$(id -u "$user")" != 0 ]] || die 'Expected the installing non-root user.'
[[ "$node" =~ ^/[a-zA-Z0-9_./-]+$ && -x "$node" ]] || die 'Node path must be absolute and executable.'
[[ "$(systemctl show --property=ActiveState --value velvet-ptp-client.service)" =~ ^(inactive|failed)$ ]] || die 'Stop the client clock service before installing or upgrading management.'
if ! systemctl is-active --quiet velvet-ptp-client-web.service && ss -ltnH 'sport = :8790' | grep -q .; then
  die 'Port 8790 is occupied. Stop the foreground dashboard before installing management.'
fi
src="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
bash "$src/deploy/allow-ptp-apparmor.sh"
dest=/opt/velvet-open-ptp/linux-client
config=/etc/velvet-ptp-client
for target in /opt/velvet-open-ptp "$dest" "$dest/public" "$config"; do
  [[ ! -L "$target" ]] || die "Unexpected symlink: $target"
  if [[ -e "$target" ]]; then
    [[ -d "$target" && "$(stat -c %u "$target")" == 0 ]] || die "Unexpected directory ownership: $target"
    mode="$(stat -c %a "$target")"
    (( (8#$mode & 8#022) == 0 )) || die "Directory is writable by other users: $target"
  fi
done
install -d -m 0755 "$dest" "$dest/public" "$config"
for file in managed.py auth.py telemetry.py fallback.py server.mjs monitor.mjs model.mjs admin.mjs history.mjs package.json; do
  [[ ! -L "$dest/$file" ]] || die "Unexpected symlink: $dest/$file"
  install -o root -g root -m 0644 "$src/$file" "$dest/$file"
done
for file in index.html app.js style.css history-view.mjs; do
  [[ ! -L "$dest/public/$file" ]] || die "Unexpected symlink: $dest/public/$file"
  install -o root -g root -m 0644 "$src/public/$file" "$dest/public/$file"
done
password="$config/admin-password.json"
token="$config/admin-token"
[[ ! -L "$password" && ! -L "$token" && ! -L "$config/profile.json" ]] || die 'Unexpected configuration symlink.'
if [[ -e "$password" ]]; then
  [[ -f "$password" && "$(stat -c '%u:%g:%a' "$password")" == '0:0:600' ]] || die 'Unexpected password verifier permissions.'
fi
if [[ -e "$token" ]]; then
  [[ -f "$token" && "$(stat -c '%u:%g:%a' "$token")" == '0:0:600' ]] || die 'Unexpected legacy token permissions.'
fi
systemctl stop velvet-ptp-client-web.service velvet-ptp-client-admin.socket velvet-ptp-client-admin.service 2>/dev/null || true
install -m 0644 "$src/deploy/velvet-ptp-client.service" "$src/deploy/velvet-ptp-client-admin.socket" "$src/deploy/velvet-ptp-client-admin.service" /etc/systemd/system/
install -d -m 0755 /etc/systemd/system/velvet-ptp-client-admin.socket.d
cat > /etc/systemd/system/velvet-ptp-client-admin.socket.d/user.conf <<EOF
[Socket]
SocketUser=$user
EOF
cat > /etc/systemd/system/velvet-ptp-client-web.service <<EOF
[Unit]
Description=Velvet Open PTP Linux Client dashboard
After=network.target velvet-ptp-client-admin.socket
Wants=velvet-ptp-client-admin.socket
[Service]
Type=simple
User=$user
WorkingDirectory=$dest
Environment=PATH=/usr/bin:/usr/sbin:/bin:/sbin
ExecStart=$node $dest/server.mjs
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
Restart=on-failure
RestartSec=3
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now velvet-ptp-client-admin.socket velvet-ptp-client-web.service
sleep 1
systemctl is-active --quiet velvet-ptp-client-web.service || die 'Dashboard startup failed. Inspect journalctl -u velvet-ptp-client-web.'
echo 'Management dashboard installed: http://127.0.0.1:8790'
# The previous broker is stopped and no longer accepts the legacy token.
if [[ -f "$token" ]]; then rm -- "$token"; fi
echo 'Set an administration password on first Web UI access, or sign in with the existing password.'
echo 'Reset locally: sudo /usr/bin/python3 -I /opt/velvet-open-ptp/linux-client/managed.py reset-password'
echo 'The clock service was not started or enabled. Configure and unlock the dashboard.'
