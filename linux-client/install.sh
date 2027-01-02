#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Install dependencies without starting or reconfiguring clock services.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
source ./runtime.sh
die() { echo "ERROR: $*" >&2; exit 1; }
if [[ "${1:-}" == --help && $# == 1 ]]; then
  echo 'Usage: bash install.sh [--managed [--with-ntp]]  (as a normal user)'
  echo 'Installs dependencies and runs tests. --managed additionally installs the local management and dashboard services, but never activates clock discipline.'
  exit 0
fi
managed=0
with_ntp=0
for argument in "$@"; do
  case "$argument" in
    --managed) (( managed == 0 )) || die 'Duplicate --managed'; managed=1 ;;
    --with-ntp) (( with_ntp == 0 )) || die 'Duplicate --with-ntp'; with_ntp=1 ;;
    *) die 'Unknown argument. Use --help.' ;;
  esac
done
(( ! with_ntp || managed )) || die '--with-ntp requires --managed.'
(( EUID != 0 )) || die 'Run as your regular Ubuntu user (not sudo); the installer will request sudo when needed.'
[[ -r /etc/os-release ]] || die 'Cannot identify operating system.'
source /etc/os-release
[[ "${ID:-}" == ubuntu ]] || die 'This preview installer targets Ubuntu.'
case "${VERSION_ID:-}" in
  24.04|26.04) ;;
  *) die "Ubuntu ${VERSION_ID:-unknown} has not been targeted yet." ;;
esac
case "$(uname -m)" in
  x86_64) arch=x64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) die 'Only x86_64 and ARM64 are supported by this installer.' ;;
esac
export PATH="$PATH:/usr/sbin:/sbin"
command -v apt-get >/dev/null || die 'APT not available.'
command -v sudo >/dev/null || die 'sudo is required.'
command -v systemctl >/dev/null || die 'systemd is required.'
[[ "$(cat /proc/1/comm)" == systemd ]] || die 'Run on a booted Ubuntu system with systemd (not a container without systemd).'
installed() { [[ "$(dpkg-query -W -f='${db:Status-Status}' "$1" 2>/dev/null || true)" == installed ]]; }
packages=()
for package in ethtool ca-certificates curl xz-utils procps python3 iproute2; do
  installed "$package" || packages+=("$package")
done
new_ptp=0
new_ntp=0
if (( with_ntp )) && ! installed chrony; then
  # Never replace an unrelated system time daemon automatically.
  [[ ! -e /etc/chrony ]] || die 'Existing Chrony configuration found; review the package installation first.'
  command -v chronyd >/dev/null && die 'Existing non-package chronyd detected.'
  packages+=(chrony)
  new_ntp=1
fi
if ! installed linuxptp; then
  status="$(dpkg-query -W -f='${db:Status-Status}' linuxptp 2>/dev/null || true)"
  [[ -z "$status" || "$status" == not-installed ]] || die "LinuxPTP is in dpkg state '$status'. Review the existing installation first."
  [[ ! -e /etc/linuxptp ]] || die 'Existing /etc/linuxptp found. Review the existing clock configuration first.'
  process_exists() {
    local comm name
    for comm in /proc/[0-9]*/comm; do
      IFS= read -r name < "$comm" 2>/dev/null || continue
      [[ "$name" != "$1" ]] || return 0
    done
    return 1
  }
  for executable in ptp4l phc2sys timemaster ts2phc; do
    if command -v "$executable" >/dev/null || process_exists "$executable"; then
      die "Existing $executable detected outside the installed LinuxPTP package. Review it first."
    fi
  done
  packages+=(linuxptp)
  new_ptp=1
fi
node="$(velvet_find_node || true)"
if [[ -z "$node" ]]; then
  echo 'No suitable Node.js runtime found. Checking Ubuntu package availability.'
fi
# APT update only when needed. Never request an upgrade of installed clock packages.
if (( ${#packages[@]} )) || [[ -z "$node" ]]; then
  sudo apt-get update
fi
if [[ -z "$node" ]] && ! installed nodejs && ! command -v node >/dev/null; then
  candidate="$(LC_ALL=C apt-cache policy nodejs | awk '/Candidate:/ {print $2; exit}')"
  candidate="${candidate#*:}"
  candidate="${candidate%%[-+~]*}"
  if velvet_supported_version "$candidate"; then packages+=(nodejs); fi
fi
if (( new_ptp )); then
  # The distribution can start/enable its own clock units during package installation.
  # Mask only absent or already-masked units on a fresh LinuxPTP host.
  units=(ptp4l.service ptp4l@.service phc2sys.service phc2sys@.service timemaster.service ts2phc.service ts2phc@.service)
  unit_files="$(systemctl list-unit-files --no-legend --no-pager)" || die 'Cannot enumerate systemd unit files.'
  for unit in "${units[@]}"; do
    state="$(awk -v unit="$unit" '$1==unit {print $2}' <<< "$unit_files")"
    case "$state" in
      ''|masked) ;;
      *) die "Existing clock unit $unit (state: $state); review it first." ;;
    esac
  done
  echo 'Fresh LinuxPTP installation: protecting distribution clock units against automatic start.'
  sudo systemctl mask "${units[@]}"
  echo 'These masks remain in place intentionally; dedicated Velvet test units have different names.'
fi
if (( new_ntp )); then
  sudo apt-get -s install --no-install-recommends --no-upgrade --no-remove chrony >/dev/null || die 'Chrony requires a package migration; resolve the existing NTP package explicitly, then retry.'
  unit_files="$(systemctl list-unit-files --no-legend --no-pager)" || die 'Cannot enumerate systemd unit files.'
  for unit in chrony.service chronyd.service; do
    state="$(awk -v unit="$unit" '$1==unit {print $2}' <<< "$unit_files")"
    case "$state" in ''|masked) ;; *) die "Existing $unit ($state); review before installing." ;; esac
  done
  echo 'Fresh Chrony installation: masking distribution clock units before APT. Velvet uses its own supervised process.'
  sudo systemctl mask chrony.service chronyd.service
fi
if (( ${#packages[@]} )); then
  printf 'Installing Ubuntu dependencies: %s\n' "${packages[*]}"
  sudo apt-get install -y --no-install-recommends --no-upgrade --no-remove "${packages[@]}"
else
  echo 'Required Ubuntu packages already installed.'
fi
for executable in ptp4l phc2sys pmc ethtool systemctl journalctl; do
  command -v "$executable" >/dev/null || die "Missing required command after installation: $executable"
done
if (( with_ntp )); then
  command -v chronyd >/dev/null && command -v chronyc >/dev/null || die 'Chrony executables are unavailable.'
fi
node="$(velvet_find_node || true)"
if [[ -z "$node" ]]; then
  runtime="$(velvet_runtime_root)"
  [[ ! -e "$runtime" && ! -L "$runtime" ]] || die "Private runtime path exists but is unusable: $runtime. Inspect it before retrying."
  mkdir -p -- "$(dirname -- "$runtime")"
  staging="$(mktemp -d "$(dirname -- "$runtime")/.node-install.XXXXXXXX")"
  trap 'rm -rf -- "$staging"' EXIT
  echo 'Installing the official Node.js 24 LTS runtime for this user only.'
  curl_args=(--fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 --retry 3)
  curl "${curl_args[@]}" https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt -o "$staging/SHASUMS256.txt"
  selection="$(velvet_select_archive "$arch" "$staging/SHASUMS256.txt")" || die 'Expected exactly one valid Node.js archive checksum.'
  read -r digest archive <<< "$selection"
  version="${archive#node-}"
  version="${version%-linux-$arch.tar.xz}"
  curl "${curl_args[@]}" "https://nodejs.org/dist/$version/$archive" -o "$staging/$archive"
  (cd -- "$staging"; printf '%s  %s\n' "$digest" "$archive" | sha256sum --check --strict -)
  mkdir -- "$staging/runtime"
  tar --extract --xz --file="$staging/$archive" --directory="$staging/runtime" --strip-components=1 --no-same-owner --no-same-permissions
  [[ "$("$staging/runtime/bin/node" --version)" == "$version" ]] || die 'Unexpected Node.js binary version.'
  # Refuse to replace an existing runtime if another installer ran concurrently.
  mv -T --no-clobber -- "$staging/runtime" "$runtime"
  [[ ! -e "$staging/runtime" ]] || die 'Private runtime path appeared during installation; inspect it.'
  node="$(velvet_find_node)" || die 'Node.js runtime still unavailable.'
fi
printf 'Node.js: %s (%s)\n' "$("$node" --version)" "$node"
"$node" --test
bash test/install-runtime.test.sh
python3 -B test/test_managed.py
python3 -B test/test_auth.py
python3 -B test/test_apparmor.py
if (( managed )); then
  sudo bash deploy/install-management.sh "$(id -un)" "$(readlink -f -- "$node")"
  exit 0
fi
echo
echo 'Installation complete. Start the dashboard as this user:'
echo '  bash run.sh'
echo '  http://127.0.0.1:8790'
echo 'No clock services were activated by this installer.'
