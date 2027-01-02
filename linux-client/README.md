# Velvet Open PTP Linux Client — v0.2.9 managed development preview

MIT-licensed client dashboard and configuration generator for LinuxPTP. Target: Ubuntu 24.04 and 26.04, initially a single-interface ordinary clock. LinuxPTP and ethtool are separate system dependencies; they are not redistributed. The client can work independently of the Grandmaster and Windows component.

## Managed installation and configuration (recommended on an isolated test client)

Stop any previously launched foreground dashboard with Ctrl+C. From the updated client directory, as your normal Ubuntu user:

```bash
bash install.sh --managed
```

The installer installs the dependencies, runs tests, and installs the root-owned management backend, a restricted Unix socket with password-authenticated management and the dashboard as a system service running as the installing non-root user. The dashboard and socket start immediately and on boot; the clock engine is **not** started or enabled by the installer. Existing clock services are not disabled or replaced. Installation refuses an already running Velvet clock engine or another process occupying port 8790.

Open http://127.0.0.1:8790 (or use an SSH tunnel). At first access, **Administration** prompts you to create and confirm a password (12–128 characters). Complete setup immediately on the trusted local encoder: the first local visitor to complete setup chooses the password. Subsequent visits use **Unlock management**. Dashboard, history and monitoring remain available without authentication. The root broker saves a unique salted scrypt verifier in `/etc/velvet-ptp-client/admin-password.json` (root-only mode 0600), never the plaintext password. The browser has an HttpOnly, SameSite=Strict session cookie; the broker stores only hashed random session identifiers in memory, expires them after 30 minutes idle (active dashboard polling keeps the session alive) or 12 hours total, and revokes them on lock, broker restart or password reset. Five failed login attempts in one minute temporarily block further attempts. The HTTP listener remains loopback-only; for remote management use an SSH tunnel or remote desktop, never expose it publicly.

To reset the password locally with administrator privileges, use the interactive command:

```bash
sudo /usr/bin/python3 -I /opt/velvet-open-ptp/linux-client/managed.py reset-password
```

Enter and confirm the new password. The verifier is replaced atomically and old sessions stop being valid; the clock service and profile remain unchanged. Upgrade from token-based versions preserves the profile and boot configuration, removes the obsolete token, and prompts for initial password setup. Future upgrades preserve the password verifier. Set the NIC, PTP domain, timestamping, transport and intervals in Client configuration. Domain 10, UDPv4, E2E and log intervals 1/0/0 are the starting Velvet GM settings. Set the expected TAI−UTC offset (37 seconds only if independently confirmed for your GM). Select system-clock synchronization explicitly if required; otherwise hardware mode adjusts only the selected dedicated NIC PHC, and software mode remains free-running.

1. **Apply configuration** saves and validates the profile in a root-owned JSON file. It requires the clock engine stopped and boot startup disabled.
2. **Start** activates the dedicated client service. The supervisor checks NIC capabilities and refuses existing PTP processes; system-clock synchronization also refuses known active NTP/time services. No existing time service is automatically stopped or disabled.
3. Check the port state, Grandmaster/time properties, offset and engine journal. Hardware system synchronization starts phc2sys only after repeated observations of a client port with valid expected UTC offset and no leap flags. It is stopped on the next failed verification or changed Grandmaster. Software system synchronization first observes the GM in free-running mode, then restarts ptp4l for slew-only discipline with a bounded acquisition window. It stops if the verified GM is lost or changes after acquisition. These polling-based safeguards are not instantaneous and do not certify safe operation in production.
4. **Enable boot startup** only after successful independent validation. System-clock profiles also refuse boot activation if known NTP clock services remain enabled at boot. **Stop**, **Restart** and **Disable boot startup** are available independently. Stop does not disable boot startup or restore a previous clock value.

The application still supports read-only monitoring without management. Root management is restricted to fixed profile and systemd operations over a local Unix socket; the dashboard never runs as root. No firewall ports are opened. AppArmor restrictions vary across Ubuntu releases: if management telemetry or phc2sys fails, check the engine journal and kernel denial messages; do not disable AppArmor or grant broad permissions. The managed software and hardware clock behavior, socket permissions, AppArmor interoperability and boot sequence require actual Ubuntu validation.

v0.2.1 permits the administration broker's read-only ethtool query to use generic netlink and the IPv4 control socket. It also recognizes the newer ethtool "Hardware timestamp provider index" with the Precise qualifier, as well as the legacy "PTP Hardware Clock" field. A dedicated hardware PTP interface must be up, expose the matching /dev/ptpN device, and not be enslaved to a bridge or bond. A software interface must report both TX and RX software timestamp capability.

v0.2.2 adds narrow local AppArmor rules during managed installation when the packaged ptp4l/phc2sys profiles are already enforced. The rules permit the generated configuration and exact managed Unix socket paths, including phc2sys reply sockets. The helper validates the packaged local override include, preserves existing rules, and restores them if a reload fails. It never disables AppArmor, changes an unloaded profile, or adds capabilities. For an existing managed installation you can also run `sudo bash deploy/allow-ptp-apparmor.sh` separately. Inspect any remaining kernel denials before adding further permissions.

v0.2.3 also supports the observed Ubuntu 26.04 phc2sys package profile that includes `local/usr.sbin.ptp4l` rather than its own local file. The installer preserves that shared include, backs up the shared file exactly once, and reloads both enforced profiles after updating it. It does not patch the distribution's main profile.

## What this preview does

- Local web UI with actual, read-only PMC telemetry, client port state, Grandmaster identity, path delay and clock offset.
- Separate PHC-to-Grandmaster estimate and recent UTC-adjusted CLOCK_REALTIME servo sample for hardware timestamping. Software mode reports the PTP engine's system-clock estimate directly.
- Interface discovery and reported hardware/software timestamp capabilities.
- Configurable client-only profile, validated and downloadable from the UI, plus authenticated managed application, start/stop/restart and opt-in boot startup.
- Persistent managed-engine archive in `/var/lib/velvet-ptp-client`, independent of the dashboard. Each native `ptp4l` and `phc2sys` servo sample is written once (normally 1 Hz with the default profile), including signed offset, delay, frequency, servo state, interface, domain, and service session. The monitor-only mode retains its bounded volatile history.
- History ranges: 10 minutes, 20 minutes, 1 hour, 12 hours, 24 hours, and 7 days. The graph uses time-based buckets preserving both extrema; RMS, max, P95/P99 absolute offsets and excursion counts use the original samples in the selected range. A gap represents absent telemetry, not a zero offset.
- CSV contains original records, including independent PTP and system-servo samples (separate source rows rather than falsely time-aligned pairs), anomaly flags for absolute offsets above 10 µs, port/Grandmaster changes, service events and session IDs. It exports the selected range, not only the plotted points. PHC and system-servo offsets are different measurements, not independently verified end-to-end accuracy.
- Archive retention: seven complete UTC days plus the current day; hourly files are capped at 16 MiB. A bounded non-blocking queue protects clock supervision from slow storage. A failed write, full queue, or storage cap is reported in Diagnostics; the clock continues operating. The archive begins with this version: existing journal entries are not imported automatically.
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

This is a development preview. It has parser, API, runtime-selection, telemetry, clock-policy, handover and privileged-profile/control unit tests. Real Ubuntu hardware, APT installation, AppArmor, systemd activation, persistent storage under systemd, NTP acquisition, failover and reboot validation remain required. No automatic migration of existing clock services, Internet-facing management, standards-certified failover/leap handling or Debian package yet. Before using permanent system clock discipline, independently validate lost Sync/Announce, restart, both timestamp modes, UTC properties and absolute accuracy. The specific setting combinations do not assert AES67/SMPTE/gPTP compliance.

## Managed time-source policy (v0.2.7)

v0.2.7 adds an owner-qualified AppArmor permission for Chrony's ephemeral per-client command sockets inside the private Velvet runtime directory. The daemon and `chronyc` run under the same Chrony account; the distribution profile remains enforced and UDP command access remains disabled.

v0.2.6 fixes Chrony command compatibility (no optional `chronyc -w` switch), allows the clock supervisor to terminate its privilege-dropped Chrony child (`CAP_KILL` in the managed service), and logs control-query failure before attempting to stop the NTP writer. The sequential stop-and-wait handover safeguard is unchanged.

Existing profiles transparently retain **PTP only**, with their existing explicit system-clock opt-in. The management form offers:

- **PTP only:** existing hardware or software PTP supervisor; no NTP writer.
- **NTP only:** Chrony synchronizes the system clock from one or two explicitly configured NTP servers; no ptp4l or phc2sys process is started. The PTP interface is not required in this mode.
- **PTP preferred · NTP fallback:** hardware PTP only in this preview. ptp4l maintains/monitors the NIC PHC independently. PTP is preferred after three consistent, validated Grandmaster observations and a fresh locked PHC sample within 10 µs during acquisition. If validation or the PHC lock is lost, phc2sys is stopped immediately; NTP starts after the configurable loss timeout (30 s default). If no qualified GM has ever appeared, the same timeout applies. A flapping GM does not repeatedly postpone fallback. When NTP is active, the same validated GM must stay qualified for the configured recovery interval (60 s default) before returning to PTP. A transient offset excursion while a valid, locked PTP writer is active is recorded, not treated as loss by itself.

NTP policies require explicit **Synchronize system clock**, a valid primary server (IPv4, IPv6 or DNS name; optional distinct secondary) and installed Chrony. No public NTP pool is silently selected. Choose a trusted server on the production network. The Chrony instance is supervised in the existing managed service, runs in the foreground as the distribution Chrony service account after dropping privileges, uses only fixed command-line directives plus validated server names, has a dedicated Unix control socket and PID file in `/run/velvet-ptp-client/chrony`, disables NTP server and UDP command listeners, requests slew-only leap handling and does not use `makestep`, RTC initialization or the distribution `chrony.conf`. NTP correction is intentionally limited to a maximum slew rate of 1000 ppm; a badly incorrect clock may take time to converge. Narrow Chrony AppArmor path overrides are added only for an enforced supported package profile; existing policy remains enforced. NTP packets are not authenticated in this preview.

The supervisor stops and waits for its previous system-clock writer, checks for external clock processes again, and only then launches the next writer. A failed stop or a detected external time service blocks handover; process exit is recorded and retried with a delay. The external-service check is not a system-wide lock against arbitrary privileged programs. Keep distribution `chrony.service`, `chronyd.service`, `systemd-timesyncd.service` and any other system clock writers stopped/disabled on a managed clock host. Never run an external Chrony instance concurrently. If NTP is unreachable, the GUI reports acquisition/unverified or holdover, not synchronized. If Chrony's private control socket cannot report status for 15 seconds, the supervisor stops it and retries after a delay instead of leaving an unobservable clock writer running. NTP tracking estimates are separate from PTP servo readings and the PTP 10 µs target; they appear as a separate graph series/CSV field when a reachable source is selected and tracking is valid.

### Install / upgrade and test

On hosts already running the previous managed client, stop it and disable its boot startup before changing the profile; the installer does not silently change your selected policy:

```bash
sudo systemctl disable --now velvet-ptp-client.service
git pull --ff-only
bash install.sh --managed --with-ntp
```

If Chrony is already installed the installer preserves its distribution configuration and existing unit states. On a fresh host `--with-ntp` installs missing Chrony only if APT does not need to remove another package; it protects absent distribution Chrony units against automatic start. If APT reports a conflicting time-daemon package, explicitly resolve that migration first; the installer will not remove it automatically. Plain `--managed` still works without Chrony for PTP-only profiles. No clock discipline is started by installation.

Test off-air on Ubuntu before enabling boot startup. First validate NTP-only against a trusted server; inspect the dashboard for the selected server, stratum and synchronized status. Stop the client, apply PTP preferred, start with PTP available and verify a single `phc2sys` writer. Remove only the Grandmaster reference (do not disrupt remote network connectivity); confirm phc2sys exits, wait the loss timer, then confirm one Chrony writer and a verified NTP source. Restore the GM, wait the recovery timer, confirm the Chrony process exits before phc2sys starts. Verify PTP-only regression and unavailable NTP/GM behavior. Inspect `journalctl -u velvet-ptp-client.service` and the archived `clock_writer_*`, `grandmaster_*`, `ntp_source_state_changed` events; do not enable boot startup until actual hardware validation passes.

See the LinuxPTP manuals: https://www.linuxptp.org/documentation/ptp4l/ , https://www.linuxptp.org/documentation/pmc/ and https://www.linuxptp.org/documentation/phc2sys/ .

## Comparable synchronization charts

The Windows and Linux dashboards use identical history calculations and chart rendering. The default symmetric offset axis is ±500 µs; choose Auto or ±10/50/100/500/1000 µs to compare machines on the same scale. The selectable tolerance (default ±10 µs) is independent of the scale. Clipped extrema have boundary markers and a count; all original valid samples remain in statistics and CSV export. Median absolute offset, RMS, nearest-rank P95/P99 absolute offset, peak absolute offset, signed mean and percentage within tolerance use all valid samples in the selected interval, before downsampling. The optional trailing 60 s signed median is display-only, resets on invalid data, a session/master/segment change, reversed time or a gap over 15 s, and requires a full observed window. PTP, NTP and (Linux when available) system-clock servo estimates are graphed and measured separately; mean path delay retains its own scale. These are client-reported estimates, not independent measurements of absolute clock accuracy. No servo, packet handling, clock-control policy or archive format has changed.
