#!/usr/bin/env bash
set -euo pipefail
# Explicit maintenance-window procedure for the supported adopted installation.
old=ptp-grandmaster.service
oldphc=ptp-grandmaster-phc.service
new=velvet-ptp-grandmaster.service
config=/etc/linuxptp/grandmaster.conf
newconfig=/etc/linuxptp/velvet-grandmaster.conf
envfile=/etc/velvet-open-ptp/dashboard.env
init=/usr/local/sbin/ptp-grandmaster-init.sh
units=/etc/systemd/system
state=/var/lib/velvet-open-ptp-migration
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
plan="$root/deploy/migration-plan.mjs"
export LC_ALL=C SYSTEMD_PAGER=cat SYSTEMD_COLORS=0
fail(){ echo "ERROR: $*" >&2; exit 1; }
usage(){ echo 'Usage: sudo bash deploy/migrate-adopted-grandmaster.sh --prepare | --cutover --confirm-interruption | --retry --confirm-interruption | --rollback --confirm-interruption'; }
[[ "$EUID" -eq 0 ]] || fail 'Run via sudo.'
action=${1:-}; case "$action" in
  --prepare) [[ $# -eq 1 ]] || fail 'Unexpected arguments.';;
  --cutover|--retry|--rollback) [[ $# -eq 2 && "$2" == --confirm-interruption ]] || fail 'Explicit interruption confirmation required.';;
  --help|-h) usage; exit 0;; *) usage; exit 1;;
esac
exec 9>/run/velvet-open-ptp-migration.lock
flock -n 9 || fail 'Another migration process is running.'
rootfile(){ local f=$1 mode; [[ -f "$f" && ! -L "$f" && "$(stat -c '%u:%g' "$f")" == 0:0 ]] || return 1; mode=$(stat -c '%a' "$f"); (( (8#$mode & 8#022) == 0 )); }
active(){ systemctl is-active --quiet "$1"; }
phase(){ printf '%s\n' "$1" > "$state/phase.new" && mv -f -- "$state/phase.new" "$state/phase"; }
root_state(){ [[ -d "$state" && ! -L "$state" && "$(stat -c '%u:%g:%a' "$state")" == 0:0:700 && -f "$state/phase" ]] || fail 'Missing or unsafe migration state.'; }
read_profile(){ local result; result=$(/usr/bin/node "$plan" inspect "$config") || fail 'Unsupported adopted configuration.'; read -r domain iface <<< "$result"; [[ "$domain" =~ ^[0-9]+$ && "$iface" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,14}$ ]] || fail 'Cannot determine adopted profile.'; }
# Root-only, fixed GET commands. LinuxPTP requires UDS-RW for PORT_PROPERTIES_NP.
query(){ /usr/sbin/pmc -u -b 0 -d "$domain" -s /var/run/ptp4l 'GET DEFAULT_DATA_SET' 'GET PORT_DATA_SET' 'GET PORT_PROPERTIES_NP' 'GET TIME_PROPERTIES_DATA_SET' > "$1"; }
verify_adopted_units(){
  local unit pid args
  for f in "$config" "$envfile" "$init" "$units/$old" "$units/$oldphc"; do rootfile "$f" || fail "Unsupported file ownership or mode: $f"; done
  for unit in "$old" "$oldphc"; do
    [[ "$(systemctl show "$unit" -p FragmentPath --value)" == "$units/$unit" && -z "$(systemctl show "$unit" -p DropInPaths --value)" ]] || fail "Unexpected unit or drop-in: $unit"
    [[ "$(systemctl is-enabled "$unit")" == enabled ]] && active "$unit" || fail "Expected active, enabled adopted unit: $unit"
    ! grep -Eq '^[[:space:]]*(Also|Alias)[[:space:]]*=' "$units/$unit" || fail "Unexpected install dependencies in $unit"
  done
  for unit in ptp4l.service phc2sys.service; do if active "$unit" || systemctl is-enabled --quiet "$unit" 2>/dev/null; then fail "Another clock unit is active or enabled: $unit"; fi; done
  pid=$(systemctl show "$old" -p MainPID --value); [[ "$pid" =~ ^[1-9][0-9]*$ ]] || fail 'No PTP process.'
  args=$(tr '\0' ' ' < "/proc/$pid/cmdline"); [[ "$args" == "/usr/sbin/ptp4l -f /etc/linuxptp/grandmaster.conf -m -q " ]] || fail 'PTP command differs from the supported adopted layout.'
  pid=$(systemctl show "$oldphc" -p MainPID --value); [[ "$pid" =~ ^[1-9][0-9]*$ ]] || fail 'No PHC process.'
  args=$(tr '\0' ' ' < "/proc/$pid/cmdline"); [[ "$args" == "/usr/sbin/phc2sys -s CLOCK_REALTIME -c $iface -n $domain -z /var/run/ptp4lro -w -m -q -u 10 " ]] || fail 'PHC command differs from the supported adopted layout.'
  [[ "$(pgrep -xc ptp4l)" == 1 && "$(pgrep -xc phc2sys)" == 1 ]] || fail 'Unexpected additional LinuxPTP processes.'
  active chrony.service || fail 'Chrony is not active.'
  LC_ALL=C chronyc -n tracking | grep -Eq '^Leap status[[:space:]]*:[[:space:]]*Normal$' || fail 'Chrony must report normal leap status.'
  [[ -f /opt/velvet-open-ptp/grandmaster/managed-engine.mjs ]] || fail 'Update Velvet with deploy/install.sh first.'
}
unchanged_original(){
  cmp -s "$config" "$state/adopted.conf" && cmp -s "$units/$old" "$state/ptp-grandmaster.service" && cmp -s "$units/$oldphc" "$state/ptp-grandmaster-phc.service" && cmp -s "$init" "$state/ptp-grandmaster-init.sh"
}
ensure_new_absent(){ for f in "$newconfig" "$units/$new"; do [[ ! -e "$f" && ! -L "$f" ]] || fail "Managed target already exists: $f"; done; if active "$new" || systemctl is-enabled --quiet "$new" 2>/dev/null; then fail 'Managed clock is already active or enabled.'; fi; }
verify_retry_targets(){
  # Never overwrite artifacts from an earlier attempt or a manually edited clock.
  rootfile "$newconfig" && rootfile "$units/$new" || fail 'Managed targets from the previous attempt are missing or unsafe.'
  cmp -s "$newconfig" "$state/managed.conf" && cmp -s "$units/$new" "$root/deploy/$new" || fail 'Managed targets changed after rollback; manual review required.'
  [[ "$(systemctl show "$new" -p FragmentPath --value)" == "$units/$new" && -z "$(systemctl show "$new" -p DropInPaths --value)" ]] || fail 'Unexpected managed unit or drop-in.'
  [[ "$(systemctl is-enabled "$new")" == disabled ]] && ! active "$new" || fail 'Managed service must be disabled and stopped before retry.'
}
check_chrony_runtime(){
  echo 'Checking Chrony from the managed service capability boundary before interrupting PTP.'
  systemd-run --wait --pipe --collect --property=NoNewPrivileges=yes \
    --property='CapabilityBoundingSet=CAP_SYS_TIME CAP_NET_ADMIN CAP_NET_RAW CAP_NET_BIND_SERVICE CAP_SYS_NICE' \
    /usr/bin/node /opt/velvet-open-ptp/grandmaster/managed-engine.mjs --check-chrony || fail 'Chrony runtime preflight failed. Original PTP services are still running.'
}
atomic_dashboard(){ local source=$1 tmp; tmp=$(mktemp /etc/velvet-open-ptp/.migration-env.XXXXXX) || return 1; if ! install -m "$(stat -c '%a' "$state/dashboard.env")" "$source" "$tmp" || ! mv -f -- "$tmp" "$envfile"; then rm -f -- "$tmp"; return 1; fi; }
pause_admin(){ if active velvet-open-ptp-admin.socket; then systemctl stop velvet-open-ptp-admin.socket || return 1; fi; if active velvet-open-ptp-admin.service; then systemctl stop velvet-open-ptp-admin.service || return 1; fi; }
refresh_dashboard(){ systemctl restart velvet-open-ptp.service || return 1; if [[ "$(cat "$state/admin-socket-active")" == yes ]]; then systemctl start velvet-open-ptp-admin.socket || return 1; fi; systemctl start velvet-open-ptp-status.service || return 1; }
restore_original(){
  echo 'Restoring the original adopted Grandmaster…'
  # Never start the old clock if a managed clock might still be running.
  pause_admin || return 1
  if [[ -f "$units/$new" ]]; then systemctl daemon-reload || return 1; systemctl stop "$new" || return 1; systemctl disable "$new" || return 1; fi
  if active "$new"; then echo 'Managed clock did not stop; refusing to start a second clock.' >&2; return 1; fi
  unchanged_original || { echo 'Original files changed; manual review required.' >&2; return 1; }
  # Prior to starting either legacy service, allow only its own already-running
  # process (an early failure may have happened before stopping the old clock).
  local p expected
  for p in ptp4l phc2sys; do
    if [[ "$p" == ptp4l ]]; then expected=$(systemctl show "$old" -p MainPID --value); else expected=$(systemctl show "$oldphc" -p MainPID --value); fi
    if pgrep -x "$p" >/dev/null && [[ "$(pgrep -x "$p")" != "$expected" ]]; then echo "Unexpected $p process; refusing to start another clock." >&2; return 1; fi
  done
  systemctl daemon-reload || return 1
  systemctl enable "$old" "$oldphc" || return 1
  systemctl start "$old" || return 1
  systemctl start "$oldphc" || return 1
  active "$old" && active "$oldphc" || return 1
  query "$state/rollback-pmc.txt" || return 1
  /usr/bin/node "$plan" verify-adopted "$state" "$state/rollback-pmc.txt" || return 1
  if cmp -s "$envfile" "$state/managed-dashboard.env"; then atomic_dashboard "$state/dashboard.env" || return 1
  elif ! cmp -s "$envfile" "$state/dashboard.env"; then echo 'Dashboard configuration changed externally; restore it manually from backup.' >&2; return 1; fi
  refresh_dashboard || return 1
  phase rolled-back || return 1
  echo 'Original PTP and PHC services restored. Managed clock is stopped and disabled. Chrony was not restarted.'
}

if [[ "$action" == --prepare ]]; then
  [[ ! -e "$state" && ! -L "$state" ]] || fail "Migration state already exists: $state. Inspect it before preparing another migration."
  read_profile; verify_adopted_units; ensure_new_absent
  stage=$(mktemp -d /var/lib/velvet-open-ptp-migration.XXXXXX); chmod 0700 "$stage"
  trap 'rm -f -- "$stage/adopted.conf" "$stage/dashboard.env" "$stage/ptp-grandmaster.service" "$stage/ptp-grandmaster-phc.service" "$stage/ptp-grandmaster-init.sh" "$stage/live-pmc.txt" "$stage/managed.conf" "$stage/managed-dashboard.env" "$stage/admin-socket-active" "$stage/phase"; rmdir -- "$stage" 2>/dev/null || true' EXIT
  cp -p -- "$config" "$stage/adopted.conf"; cp -p -- "$envfile" "$stage/dashboard.env"; cp -p -- "$units/$old" "$units/$oldphc" "$init" "$stage/"
  if active velvet-open-ptp-admin.socket; then echo yes > "$stage/admin-socket-active"; else echo no > "$stage/admin-socket-active"; fi
  query "$stage/live-pmc.txt"
  /usr/bin/node "$plan" prepare "$stage"
  printf 'prepared\n' > "$stage/phase"
  mv -T -- "$stage" "$state"; trap - EXIT
  echo "Prepared and backed up to $state. No clock, package, service or dashboard settings were changed."
  echo 'Review the profile and schedule a maintenance window before confirming the cutover.'
  exit 0
fi

root_state; read_profile
if [[ "$action" == --rollback ]]; then
  case "$(cat "$state/phase")" in committed|switching|rollback-failed) ;; *) fail 'No committed or interrupted cutover to roll back.';; esac
  echo 'Rollback will interrupt PTP distribution.'
  if ! restore_original; then phase rollback-failed; fail "Rollback incomplete. Backups: $state; inspect the services before starting any other PTP engine."; fi
  exit 0
fi
if [[ "$action" == --retry ]]; then
  [[ "$(cat "$state/phase")" == rolled-back ]] || fail 'Retry requires a successfully restored adopted installation.'
  verify_adopted_units; verify_retry_targets
else
  [[ "$(cat "$state/phase")" == prepared ]] || fail 'Run the preparation first, or inspect previous migration state.'
  verify_adopted_units; ensure_new_absent
fi
unchanged_original && cmp -s "$envfile" "$state/dashboard.env" || fail 'Adopted configuration changed after preparation.'
query "$state/pre-cutover-pmc.txt"; /usr/bin/node "$plan" verify-adopted "$state" "$state/pre-cutover-pmc.txt"
check_chrony_runtime
phase switching
trap 'rc=$?; trap - EXIT INT TERM HUP; if [[ "$rc" -ne 0 ]]; then if ! restore_original; then phase rollback-failed; echo "Automatic rollback incomplete. Inspect $state and run --rollback --confirm-interruption only after review." >&2; fi; fi; exit "$rc"' EXIT
trap 'exit 130' INT; trap 'exit 143' TERM HUP
pause_admin
unchanged_original && cmp -s "$envfile" "$state/dashboard.env" || fail 'Configuration changed while quiescing administration.'
if [[ "$action" == --retry ]]; then verify_retry_targets; else ensure_new_absent; fi
echo 'Maintenance cutover: stopping adopted PTP and PHC services.'
systemctl stop "$old"
systemctl stop "$oldphc"
if pgrep -x ptp4l >/dev/null || pgrep -x phc2sys >/dev/null; then fail 'Clock processes remain; refusing to start managed engine.'; fi
systemctl disable "$old" "$oldphc"
if [[ "$action" != --retry ]]; then
  install -m 0644 "$state/managed.conf" "$newconfig"
  install -m 0644 "$root/deploy/$new" "$units/$new"
fi
systemctl daemon-reload
echo 'Starting the managed engine; PHC readiness is checked before PTP transmission.'
systemctl start "$new"
query "$state/managed-pmc.txt"; /usr/bin/node "$plan" verify-managed "$state" "$state/managed-pmc.txt"
systemctl enable "$new"
atomic_dashboard "$state/managed-dashboard.env"
refresh_dashboard
phase committed
trap - EXIT INT TERM HUP
echo "Migration committed. Original files and units retained; backups: $state."
echo 'Validate client timing independently. To revert during maintenance: --rollback --confirm-interruption.'
