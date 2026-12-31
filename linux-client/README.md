# Velvet Open PTP Linux Client — v0.1.0 development preview

MIT-licensed client dashboard and configuration generator for LinuxPTP. Target: Ubuntu 24.04 and 26.04, initially a single-interface ordinary clock. LinuxPTP and ethtool are separate system dependencies; they are not redistributed. The client can work independently of the Grandmaster and Windows component.

## What this preview does

- Local web UI with actual, read-only PMC telemetry, client port state, Grandmaster identity, path delay and clock offset.
- Separate PHC-to-Grandmaster estimate and recent UTC-adjusted CLOCK_REALTIME servo sample for hardware timestamping. Software mode reports the PTP engine's system-clock estimate directly.
- Interface discovery and reported hardware/software timestamp capabilities.
- Configurable client-only profile, validated and downloadable from the UI; no web endpoint can activate or modify clock services.
- Rolling history (up to 720 polls in memory), graph, PTP RMS / maximum magnitude over the displayed window, CSV export and diagnostics.
- The 10 microsecond status is a threshold on reported offsets, not a measured absolute accuracy or certification. In hardware mode the sum of absolute reported PTP and system servo offsets is used as a conservative indicator, not a simultaneous calibrated measurement.

## Install and start the dashboard

On an isolated Ubuntu 24.04 or 26.04 test client (x86-64 or ARM64), clone the repository first and then run the installer as your **regular user**, not with sudo:

```bash
cd Velvet_Open_PTP/linux-client
bash install.sh
bash run.sh
```

The installer checks existing packages and installs missing LinuxPTP, ethtool and supporting Ubuntu utilities through APT. It uses sudo only for system package installation and, on a fresh LinuxPTP installation, protective masks for the distribution's clock service units. The masks deliberately remain in place so a package cannot start its default clock services on installation or boot; the explicitly started Velvet test service names below are independent. If LinuxPTP is already installed, its existing units and configuration are unchanged. Existing non-package clock installations or partial LinuxPTP package states require administrator review. The installer never starts PTP, phc2sys, or the dashboard, and does not stop Chrony or other existing time services.

Node.js 22+ (even-numbered release) is selected automatically. If the Ubuntu distribution's package is too old or an incompatible Node installation exists, the installer downloads the current official Node.js 24 LTS archive for the user's architecture from nodejs.org, verifies SHA-256 against the official HTTPS checksum manifest, and extracts it into `$XDG_DATA_HOME/velvet-open-ptp/linux-client/node24` (default: `~/.local/share/velvet-open-ptp/linux-client/node24`). No external APT repository, npm dependencies, global Node replacement or root execution of the downloaded archive is needed. The checksum is not a separate GPG-signature verification. Keep the private runtime patched; the installer reuses a compatible existing runtime rather than auto-updating it.

The installer runs the Node tests and shell runtime-selection tests. If the package installation fails after creating the protective masks, they remain as a precaution; inspect the package state before retrying. To repeat them later:

```bash
bash run.sh --test
```

Open http://127.0.0.1:8790. For a remote machine, tunnel the UI:

```bash
ssh -L 8790:127.0.0.1:8790 USER@CLIENT_IP
```

Run the dashboard as a normal user, never as root. No npm dependencies or build step. Keep installation and explicit clock activation separate, and never install on a production Grandmaster without a reviewed migration plan.

The monitoring settings are independent of the draft profile. For an existing installation, point the dashboard at the actual read-only socket and domain, e.g.:

```bash
VELVET_CLIENT_DOMAIN=10 \
VELVET_CLIENT_SOCKET=/run/ptp4lro \
VELVET_CLIENT_TIMESTAMPING=hardware \
VELVET_CLIENT_SERVO_UNIT=phc2sys.service \
bash run.sh
```

The default settings are domain 10, hardware timestamping, read-only socket `/run/velvet-ptp-client/ptp4lro` and servo unit `velvet-ptp-client-phc.service`. Set `VELVET_CLIENT_TIMESTAMPING=software` to monitor a software-timestamped client. The dashboard does not infer the timestamp mode from PMC; set it correctly. Journal access depends on existing host permissions; missing or stale servo samples are reported as unavailable. Some Ubuntu AppArmor profiles restrict PMC's local temporary socket or the custom engine socket; inspect denial logs and use a narrowly scoped local policy if needed. Do not disable AppArmor or broaden journal access solely to suppress warnings.

## First isolated client test (hardware mode)

1. Select the actual NIC and domain in the Configuration panel. Use UDPv4/E2E, domain 10, hardware timestamping and the default intervals to match the initial Velvet GM profile. Confirm hardware TX, RX and raw clock support and a PHC identifier. The generated profile requests client-only operation and PTPv2 minor version 0.
2. Download `velvet-client.conf`, review the contents, and copy it to a root-owned path on the Ubuntu client. Use a fresh test host. Inspect existing clock processes and service status before running any clock-adjustment command:

```bash
pgrep -a 'ptp4l|phc2sys|chronyd|ntpd' || true
systemctl status ptp4l phc2sys chrony systemd-timesyncd ntp ntpsec --no-pager
```

Do not start a second PTP engine on the same PHC or a second system clock discipline. If existing services are present, stop here and plan the migration separately. Do not run these commands on the Velvet Grandmaster or a production clock.

3. When authorized and isolated, start a temporary managed process. The path below assumes the reviewed file is in your current directory:

```bash
sudo install -d -m 0755 /etc/velvet-ptp-client
sudo install -m 0644 velvet-client.conf /etc/velvet-ptp-client/client.conf
sudo systemd-run --unit=velvet-ptp-client --property=RuntimeDirectory=velvet-ptp-client \
  /usr/sbin/ptp4l -f /etc/velvet-ptp-client/client.conf -m
sudo journalctl -u velvet-ptp-client -f
```

This changes the NIC PHC in hardware mode; in software mode it can change the system clock directly. It does not configure boot startup. Check actual binary paths using `command -v` first. The dashboard should report the client port, the GM and current estimates. Confirm the Grandmaster identity, and use the read-only PMC socket to check time properties, including correct UTC offset, timescale, valid UTC offset flag and leap flags.

4. **Only for hardware mode**, after confirming the selected Grandmaster, PTP time properties, and that no other process can adjust the system clock, explicitly start the system-clock servo. This example uses domain 10; replace it if the profile differs. The automatic mode follows the client port and receives the UTC offset from LinuxPTP. A clock step or slew is possible. Test only on an isolated host.

```bash
sudo systemd-run --unit=velvet-ptp-client-phc \
  --property=After=velvet-ptp-client.service \
  --property=BindsTo=velvet-ptp-client.service \
  /usr/sbin/phc2sys -a -r -n 10 -z /run/velvet-ptp-client/ptp4l -m
```

Do not run phc2sys in software timestamping mode. Verify the unit's journal and dashboard. Stop the transient services after testing:

```bash
sudo systemctl stop velvet-ptp-client-phc.service velvet-ptp-client.service
```

Stopping does not restore a previous clock value or time service. Restore the original approved clock configuration independently.

## Limits and next milestone

This is a development preview. It has parser, API and runtime-selection tests, not yet real Ubuntu hardware or APT installation validation. No automatic migration, privilege broker, one-click service activation, persistent history, authenticated remote management, automatic failover, leap-event protection or Debian package yet. An exported profile requires administrator review and manual activation. Before enabling permanent system clock discipline, add a restricted privileged supervisor, conflict checks, verified UTC/leap handling, service lifecycle, and tests for lost Sync/Announce, restart, timestamp modes, and absolute accuracy. The specific setting combinations do not assert AES67/SMPTE/gPTP compliance.

See the LinuxPTP manuals: https://www.linuxptp.org/documentation/ptp4l/ , https://www.linuxptp.org/documentation/pmc/ and https://www.linuxptp.org/documentation/phc2sys/ .
