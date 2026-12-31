#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Add only the local file/socket permissions needed by the managed client.
set -euo pipefail
die(){ echo "ERROR: $*" >&2; exit 1; }
[[ $EUID == 0 && $# == 0 ]] || die 'Run via sudo bash deploy/allow-ptp-apparmor.sh.'
if [[ ! -r /sys/module/apparmor/parameters/enabled ]] || [[ "$(cat /sys/module/apparmor/parameters/enabled)" != Y ]]; then
  echo 'AppArmor is not enabled; no local policy changes needed.'
  exit 0
fi

root=/etc/apparmor.d
loaded=/sys/kernel/security/apparmor/profiles
[[ -r "$loaded" ]] || die 'Cannot inspect loaded AppArmor profiles.'
profiles=()
for program in ptp4l phc2sys; do
  # Never reload/enable a profile that was not already loaded in enforce mode.
  if ! grep -Fxq "$program (enforce)" "$loaded" && ! grep -Fxq "/usr/sbin/$program (enforce)" "$loaded"; then
    echo "No enforced $program AppArmor profile detected; leaving it unchanged."
    continue
  fi
  name="usr.sbin.$program"
  profile="$root/$name"
  local_rules="$root/local/$name"
  [[ -f "$profile" && ! -L "$profile" && ! -e "$root/disable/$name" ]] || die "Unexpected or disabled AppArmor profile: $profile"
  grep -Eq "^[[:space:]]*#?include([[:space:]]+if[[:space:]]+exists)?[[:space:]]+<local/usr[.]sbin[.]$program>[[:space:]]*$" "$profile" || die "$profile lacks the expected local override; inspect it manually."
  [[ ! -L "$local_rules" && ( ! -e "$local_rules" || -f "$local_rules" ) ]] || die "Unexpected local override: $local_rules"
  profiles+=("$name")
done
(( ${#profiles[@]} )) || exit 0
command -v apparmor_parser >/dev/null || die 'AppArmor parser not found.'
[[ ! -L "$root/local" ]] || die 'AppArmor local directory is a symlink.'
[[ -d "$root/local" ]] || install -d -m 0755 "$root/local"
backup="$(mktemp -d)"
committed=0
staged=()
cleanup(){
  local code=$?
  if (( ! committed )); then
    echo 'AppArmor update failed; restoring previous local overrides.' >&2
    local name failed=0
    for name in "${staged[@]}"; do
      if [[ -f "$backup/$name" ]]; then
        cp -a -- "$backup/$name" "$root/local/$name" || failed=1
      else
        rm -f -- "$root/local/$name" || failed=1
      fi
      apparmor_parser -r -T "$root/$name" || failed=1
    done
    if (( failed )); then
      echo "Rollback incomplete; backups retained at $backup" >&2
      return
    fi
  fi
  rm -f -- "$backup"/usr.sbin.ptp4l "$backup"/usr.sbin.phc2sys
  rmdir -- "$backup"
  return "$code"
}
trap cleanup EXIT
for name in "${profiles[@]}"; do
  local_rules="$root/local/$name"
  if [[ -e "$local_rules" ]]; then cp -a -- "$local_rules" "$backup/$name"; fi
  staged+=("$name")
  case "$name" in
    usr.sbin.ptp4l)
      rules=(
        '  /run/velvet-ptp-client/ptp4l.conf r,'
        '  /run/velvet-ptp-client/ptp4l rw,'
        '  /run/velvet-ptp-client/ptp4lro rw,'
        '  /run/velvet-ptp-client/pmc rw,'
        '  /run/phc2sys.[0-9]* rw,'
      )
      ;;
    usr.sbin.phc2sys)
      rules=(
        '  /run/velvet-ptp-client/ptp4l rw,'
      )
      ;;
  esac
  changed=0
  for rule in "${rules[@]}"; do
    if ! grep -Fxq -- "$rule" "$local_rules" 2>/dev/null; then
      if (( ! changed )); then
        printf '\n# Velvet Open PTP Linux managed client: fixed local paths\n' >> "$local_rules"
        changed=1
      fi
      printf '%s\n' "$rule" >> "$local_rules"
    fi
  done
  # Re-load even when the rules exist, in case the loaded policy predates them.
  apparmor_parser -r -T "$root/$name"
done
committed=1
echo 'Velvet local AppArmor paths installed; existing enforcement remains enabled.'
