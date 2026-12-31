#!/usr/bin/env bash
set -euo pipefail
echo '=== ADOPTED GRANDMASTER MIGRATION PRECHECK (read-only) ==='
echo '--- Clock unit and process ownership ---'
systemctl --no-pager --full show ptp-grandmaster.service -p LoadState -p ActiveState -p UnitFileState -p FragmentPath -p DropInPaths -p MainPID -p ControlGroup -p KillMode -p ExecStart -p ExecStartPre -p ExecStartPost
systemctl --no-pager --full show ptp-grandmaster-phc.service phc2sys.service ptp4l.service chrony.service -p Id -p ActiveState -p MainPID -p ControlGroup
ps -eo pid=,ppid=,comm= | awk '$3=="ptp4l" || $3=="phc2sys" || $3=="chronyd"'
echo '--- Selected non-secret PTP configuration fields ---'
grep -E '^[[:space:]]*(\[.*\]|domainNumber[[:space:]]|priority[12][[:space:]]|clockClass[[:space:]]|clockAccuracy[[:space:]]|network_transport[[:space:]]|delay_mechanism[[:space:]]|time_stamping[[:space:]]|twoStepFlag[[:space:]]|ptp_minor_version[[:space:]]|logAnnounceInterval[[:space:]]|logSyncInterval[[:space:]]|logMinDelayReqInterval[[:space:]]|serverOnly[[:space:]]|masterOnly[[:space:]]|utc_offset[[:space:]]|uds_ro_address[[:space:]])' /etc/linuxptp/grandmaster.conf || true
echo '--- Current PTP-related dashboard settings (not the admin token) ---'
grep -E '^VELVET_PTP_(CONFIG|SERVICE|DOMAIN|INTERFACE|RO_SOCKET)=' /etc/velvet-open-ptp/dashboard.env || true
echo '--- Chrony and PTP hardware ---'
chronyc -n tracking
echo 'Review output before sharing. No clocks or configuration files were changed.'
