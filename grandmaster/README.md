# Velvet Open PTP Grandmaster — v0.3.8 preview

A web dashboard and optional managed LinuxPTP Grandmaster with a Chrony reference. Monitoring runs as a separate, unprivileged service. There are two installation modes:

- **Adopted**: monitor and manage supported settings on an existing LinuxPTP installation without replacing its clock services. Existing installations remain in this mode after upgrading.
- **Managed**: fresh-host provisioning or a supported adopted-host migration installs a dedicated service that supervises LinuxPTP and the PHC servo, with a single validated profile managed from the web UI. Profile versions v1 and v2 remain readable; new profiles use v3. The mode is a development preview and requires real-hardware validation.

## Requirements

- Ubuntu Linux (initial target: 26.04), either an existing working LinuxPTP/Chrony installation or a clean test host for the managed installer.
- Node.js 20+ available as `/usr/bin/node`, `pmc`, `chronyc`, `ethtool`, `systemctl`.
- An accessible LinuxPTP read-only management socket, typically `/var/run/ptp4lro`. Managed verification and migration additionally require root access to the default local read-write socket `/var/run/ptp4l`, because LinuxPTP restricts the `PORT_PROPERTIES_NP` GET to that socket. The unprivileged dashboard and status collectors continue to use the read-only socket.
- Read access to the actual ptp4l configuration file (do not make a sensitive configuration file world-readable; use the overrides in `dashboard.env` instead).

## Install on an existing Grandmaster

```bash
sudo apt install nodejs git
git clone https://github.com/Velvet-Circuits/Velvet_Open_PTP.git
cd Velvet_Open_PTP/grandmaster
sudo bash deploy/install.sh
sudo bash deploy/enable-status-monitoring.sh
```

The installer installs and starts only the `velvet-open-ptp.service` dashboard; it preserves existing dashboard configuration on reinstall. The separate opt-in status helper enables live PTP and systemd monitoring; see below for its permission model. Neither script restarts or modifies the PTP engine or Chrony. They do not install or replace their packages. Verify the prerequisites manually. If previously enabled, re-run `sudo bash deploy/enable-management.sh` after upgrading to reload the local administration backend without restarting the clock engine.

By default the UI listens on localhost, port **8788**. For a remote workstation, use an SSH tunnel (recommended for the preview):

```bash
ssh -L 8788:127.0.0.1:8788 USER@GRANDMASTER_IP
```

Then open `http://127.0.0.1:8788` in a browser. Alternatively, on the initial installation, explicitly select a management-interface address with `sudo bash deploy/install.sh --listen 192.0.2.10` (replace the example address with the actual address). Do not expose the unauthenticated **monitoring** interface to the Internet. On an existing installation edit `/etc/velvet-open-ptp/dashboard.env` and restart only `velvet-open-ptp`.

## Managed installation on a clean Ubuntu 26.04 host (preview)

**Do not run this installer on an existing Grandmaster or a production clock.** Validate on an isolated test network first. Choose a real, connected hardware timestamp-capable interface, a reachable NTP server, the desired PTP domain and the verified current TAI minus UTC offset. The addresses/interface below are examples; replace them with actual values.

```bash
sudo apt install git
git clone https://github.com/Velvet-Circuits/Velvet_Open_PTP.git
cd Velvet_Open_PTP/grandmaster
sudo bash deploy/provision-grandmaster.sh --confirm-fresh-host \
  --interface enp4s0 --domain 10 --ntp-server 192.0.2.1 \
  --utc-offset 37 --enable-management
```

The installer checks for an existing LinuxPTP installation, active clock processes, known clock units or existing Velvet configuration and refuses to replace them. On the fresh host it masks the packaged default `ptp4l.service` and `phc2sys.service` to prevent automatic default-clock startup, installs LinuxPTP, Chrony, ethtool, Node.js and Git using APT, checks hardware timestamping, adds only the Velvet-managed Chrony source file, installs the canonical profile `/etc/linuxptp/velvet-grandmaster.conf`, the managed service `velvet-ptp-grandmaster.service`, the UI and both status collectors. Installing Chrony can replace another default system time service. `--enable-management` additionally enables the authenticated local administration interface; omit it for monitoring only.

By default PTP transmission remains **stopped**, and the clock is not enabled at boot; you can edit the profile without starting the clock. When ready on the isolated test network:

```bash
sudo systemctl start velvet-ptp-grandmaster.service
sudo systemctl status velvet-ptp-grandmaster.service
sudo journalctl -u velvet-ptp-grandmaster.service -n 50 --no-pager
```

After successful independent client/clock validation, enable startup at boot with `sudo systemctl enable velvet-ptp-grandmaster.service`. The provisioning option `--activate` explicitly starts and enables it after successful startup; prefer staged activation for initial tests. The installer is intentionally one-time, not a reinstall/migration procedure. A failure during package installation can leave installed packages or the two unit masks in place; inspect them rather than re-running on a partially configured host. The scripts do not disable AppArmor or open network firewall ports.

### Managed clock lifecycle and limits

- One systemd unit supervises both `phc2sys` and `ptp4l`. It checks that no other LinuxPTP process is active and that the selected NIC is up with hardware TX/RX timestamping and a PHC.
- Chrony must report synchronization (remaining correction at most 1 ms) and normal leap status before the PHC servo is started. The managed supervisor checks the local Chrony monitoring endpoint at `127.0.0.1` (default UDP command port 323). With Chrony 4.8 or newer it explicitly requests `chronyc -u root` for the fixed local `waitsync` and `tracking` commands, because automatic privilege dropping would fail under its restricted capability set. No additional capabilities or remote Chrony command access are enabled. `phc2sys` runs in the **system clock → NIC PHC** direction with the configured explicit TAI−UTC offset. Before allowing `ptp4l` to start, it requires a recent PHC sample with RMS ≤10,000 ns and maximum ≤50,000 ns. These are startup sanity limits, not guarantees of end-to-end accuracy.
- After detecting the expected MASTER port, the privileged managed supervisor sets the fixed conservative grandmaster time properties over the local writable PMC socket, then verifies them using a fixed set of GET commands on that socket, including `PORT_PROPERTIES_NP`. LinuxPTP rejects that particular GET on its read-only socket. Only the privileged supervisor and restricted root admin broker use this fixed verification list; the UI and periodic status collector retain their read-only path. Domain, port identity, priorities, interface, delay mechanism, intervals, clock quality, UTC offset validity, PTP timescale, leap flags, traceability and NTP time source must match. Brief initial announcements may precede final initialization, as with the original adopted initialization script. The dashboard cannot issue arbitrary PMC SET commands. The engine tells systemd it is ready only after these checks. It stops both children if either exits; persistent stale/severely out-of-bounds PHC samples or loss of NTP synchronization also stop the engine. A failed clock does not automatically restart; inspect its journal before restarting it.
- The TAI−UTC offset must be explicitly maintained. On a reported pending leap event the engine records a persistent review marker at `/var/lib/velvet-ptp-grandmaster/leap-review.json` and refuses to start while that marker exists. After verifying the correct offset against a trusted reference and updating the profile while stopped, an administrator must deliberately remove only that marker, then start the clock again. Automatic leap-second handling is not implemented. Do not use the fixed-offset preview for unattended standards-certified timing.
- A single interface, two-step hardware timestamping, server-only behavior, conservative clock class 248 and unknown advertised clock accuracy are used. UDPv4, UDPv6 and L2 transport and E2E/P2P mechanisms are configurable; these combinations are not claims of AES67, SMPTE ST 2059, gPTP or telecom profile compliance. Independent validation is necessary, including any network switches and clients. The NIC must not be used by another process that disciplines the same PHC.

### Existing-host migration (controlled preview)

Do not use the fresh installer for migration. This preview supports only the specific adopted layout with `ptp-grandmaster.service`, `ptp-grandmaster-phc.service`, `/etc/linuxptp/grandmaster.conf` and `/usr/local/sbin/ptp-grandmaster-init.sh`. Both services must be active and enabled, with their expected single LinuxPTP processes. Unsupported configurations, conflicting services, custom unit drop-ins and unexpected live PTP time properties are refused rather than silently converted. Unknown PTP option names are reported together where the configuration syntax is valid. Review the existing initialization script and units first.

```bash
sudo bash deploy/check-migration.sh
sudo bash deploy/migrate-adopted-grandmaster.sh --prepare
```

Preparation backs up the original profile, both unit files, initialization script and dashboard settings in the root-only `/var/lib/velvet-open-ptp-migration` directory. It compares the original configuration against live management datasets using fixed GET commands (including `PORT_PROPERTIES_NP` over root-only `/var/run/ptp4l`) and generates a candidate managed profile, preserving the existing interface, domain, priorities, transport, timing intervals, configured DSCP markings for event and general PTP messages, and verified TAI-UTC offset. Both DSCP values are validated from 0 to 63 (LinuxPTP defaults to 0 if omitted), preserved across subsequent dashboard edits, and not yet editable in the UI. DSCP on actual transmitted IP packets must be independently verified; management datasets do not verify packet markings. Chrony remains unchanged. Preparation neither stops clocks nor switches the dashboard to Managed. Review the result before continuing; do not share secrets or raw configuration files publicly.

Only during an explicitly approved maintenance window on an isolated or otherwise safe network, with client interruption acceptable:

```bash
sudo bash deploy/migrate-adopted-grandmaster.sh --cutover --confirm-interruption
```

The script revalidates the original installation and tests Chrony readiness in a transient systemd service with the managed engine capability boundary before interrupting PTP. Then it pauses administration, stops and disables the old clock units, starts the managed supervisor and verifies the live management datasets before switching the dashboard. No original unit or configuration is deleted. On cutover failure it attempts to stop the managed clock and restore the old services and dashboard configuration, refusing to start competing clocks. Independent client timing validation is still required. Recovery from a failed rollback or power loss requires administrator review; it is not guaranteed automatic recovery.

To restore the adopted mode after cutover, during another maintenance window:

```bash
sudo bash deploy/migrate-adopted-grandmaster.sh --rollback --confirm-interruption
```

The new managed unit and profile remain on disk but disabled after rollback for inspection. After a successful rollback (phase `rolled-back`), install the corrected software and, during another maintenance window, retry with:

```bash
sudo bash deploy/migrate-adopted-grandmaster.sh --retry --confirm-interruption
```

Retry revalidates the original services, files, live datasets and the retained managed artifacts against the saved profile and supplied service definition. It refuses to overwrite changed managed files or reuse an active/enabled managed clock. Original backups are retained. The same runtime Chrony preflight and rollback protection apply. Preparation is deliberately one-time until the saved state has been reviewed. Do not remove backups or rerun blindly. Real Linux/systemd startup and recovery still require hardware validation.

## Optional configuration and service control

Enable only on a trusted host during a maintenance window:

```bash
sudo bash deploy/enable-management.sh
```

The helper installs a socket-activated root broker, a dedicated socket group and a dashboard systemd drop-in; it restarts only the dashboard. It does not edit clock configurations or start/stop PTP or Chrony. The broker binds only a local Unix socket with mode 0660, uses a fixed action allowlist, requires an authenticated administrator session, has `NoNewPrivileges=yes` and an empty capability bounding set. The root UID can still write the supported root-owned configuration files and control the selected PTP service. The UI remains a dynamic non-root user. The password is never stored in clear text: the broker saves a unique random salt and scrypt-derived hash in the root-only state directory. Browser administration is loopback-only; for remote access tunnel the administration listener:

```bash
ssh -L 8789:127.0.0.1:8789 USER@GRANDMASTER_IP
```

Open `http://127.0.0.1:8789/#configuration`, set and confirm an administrator password on first use (at least 12 characters, at most 256 UTF-8 bytes), or enter the existing password. The former token is removed by enable-management.sh. Passwords are never stored in browser storage or URLs. A random session identifier is held in an HttpOnly, SameSite=Strict, session cookie restricted to the administration API; it survives page reloads. The broker limits failed login attempts and expires sessions after 30 minutes idle or 12 hours total. Lock revokes the session immediately; restarting the broker revokes every session. Use only a local browser or encrypted SSH tunnel, never network plaintext HTTP for administration. Do not forward the browser's admin port onto a network or expose it through a public proxy. The administration API rejects remote and cross-origin requests. Monitoring remains read-only and available on its existing binding.

To reset a forgotten password, finish any pending configuration operation, then run:

```bash
sudo bash deploy/reset-admin-password.sh
```

This resets only the administration credential and sessions, not the clock configuration or backup. Reload the local Web UI and set a new password. On upgrades run both `sudo bash deploy/install.sh` and `sudo bash deploy/enable-management.sh` to replace the old broker; existing password files survive upgrades.

- Scan all detected network interfaces and inspect hardware timestamping support without selecting or changing the active NIC.
- Edit priority1/priority2 and supported log intervals. Domain, interface, transport, delay mechanism and clock quality are intentionally read-only on adopted installs because external scripts can depend on them. Fields with duplicate or per-port definitions are not editable. Managed installations additionally edit domain, NIC, transport, delay mechanism and explicit UTC offset through a single canonical profile, with live hardware checks at preview and apply. For Managed post-restart verification the root broker uses the same fixed GET allowlist as the supervisor; the UI receives no writable-socket access. A profile edited externally is rejected rather than overwritten.
- Add up to eight Velvet-managed NTP sources (one optional preferred source); other Chrony sources are untouched. Requires an existing root-controlled `sourcedir /etc/chrony/sources.d` directive. The broker writes only `velvet-open-ptp.sources`, then invokes `chronyc reload sources`.
- Preview changes before explicit confirmation. File revisions are checked again at apply time. A PTP edit on a running engine restarts the designated service and checks for a live MASTER port; failure attempts to restore the previous file and restart the old configuration. A stopped managed engine can save a profile without starting transmission. This checks management state, not independent clock accuracy or client lock. NTP reload does not guarantee that the new server is selected or synchronized.
- Root-owned backups are kept at `/var/lib/velvet-open-ptp-admin/last-backup.json` (last transaction only). Restore is allowed only if the current revision still matches. Backups preserve file content and permissions; manual review is required after a crash, concurrent external edit or rollback failure.
- The Overview exposes the configured Grandmaster unit's live systemd state and Start, Stop and Restart controls. Unlock administrator access first; controls are disabled when locked, while commands are pending, or during reported service transitions. Each command requires explicit confirmation, targets only the configured clock service and does not change boot enablement or restart Chrony or the dashboard. For a managed clock the supervisor stops both PTP and PHC. Stop/restart intentionally interrupts PTP: never use these controls during a live production without a planned maintenance window. A running systemd unit does not itself prove MASTER or synchronization; check live PTP status independently.
- Local browser alerts detect unavailable data, loss of reference or MASTER and threshold excursions. Defaults are 100 µs absolute NTP last offset and 1000 ns PHC RMS/absolute offset. They are adjustable browser preferences, not profile compliance limits; no persistent notification service yet.

Disable administration if not required: stop and disable `velvet-open-ptp-admin.socket` and `velvet-open-ptp-admin.service`, remove only `/etc/systemd/system/velvet-open-ptp.service.d/management.conf`, reload systemd, then restart only `velvet-open-ptp.service`. Keep the backups for recovery. Never disable AppArmor to enable administration.

## Dashboard configuration

`/etc/velvet-open-ptp/dashboard.env`:

| Setting | Default | Description |
| --- | --- | --- |
| `VELVET_LISTEN_HOST` | `127.0.0.1` | HTTP bind address |
| `VELVET_LISTEN_PORT` | `8788` | HTTP port |
| `VELVET_PTP_CONFIG` | `/etc/linuxptp/grandmaster.conf` | Existing ptp4l configuration |
| `VELVET_PTP_SERVICE` | `ptp-grandmaster.service` | Existing PTP unit to monitor |
| `VELVET_PTP_DOMAIN` | from configuration | Domain override, e.g. `10` |
| `VELVET_PTP_INTERFACE` | first configured port | Interface override, e.g. `ens1f1np1` |
| `VELVET_PTP_RO_SOCKET` | from config or `/var/run/ptp4lro` | LinuxPTP read-only management socket |
| `VELVET_POLL_MS` | `10000` | Minimum delay between collection cycles |
| `VELVET_ADMIN_PORT` | `8789` | Optional loopback-only administration listener port |
| `VELVET_PHC_SNAPSHOT` | `/run/velvet-open-ptp-phc/latest.json` | Filtered local PHC measurement file from isolated collector |
| `VELVET_PHC_LOG` | `0` | Legacy direct journal access (normally leave disabled) |

### Enable PHC monitoring (optional)

```bash
sudo bash deploy/enable-phc-monitoring.sh
```

This explicitly enables a separate, network-isolated systemd timer and collector, which reads `phc2sys` journal entries and publishes only parsed measurements in a local JSON file every ten seconds. The collector runs as a dedicated, non-login system user (`velvet-ptp-phc`) and has journal access only within its unit; the web UI does not need it. Re-running the helper migrates the private runtime directory created by v0.1.2 on systemd 258+. Neither the PTP engine nor `phc2sys` is restarted or reconfigured. Leave `VELVET_PHC_LOG=0` unless deliberately using the legacy direct journal access method.

Both individual servo offset samples and `phc2sys -u` summary statistics are supported. The latter display RMS offset, maximum absolute offset and frequency correction (ppb), with reading-delay statistics. RMS and maximum are nonnegative measures, not signed offsets. A sample older than 60 seconds is considered unavailable. If several clocks are reported, the monitored interface is preferred and ambiguous samples are not shown.

### Enable live PTP and systemd status

```bash
sudo bash deploy/enable-status-monitoring.sh
```

This explicitly enables a separate one-shot collector every ten seconds. It runs with root UID (needed for the standard PMC reply socket and systemd access on the reference host), an empty capability bounding set, and `NoNewPrivileges=yes`. It has no web listener, executes only fixed read-only PMC GETs and systemd `show` queries, and atomically publishes parsed status under `/run/velvet-open-ptp-status/`. The web UI remains an unprivileged dynamic user and never initiates PMC or systemd queries when using this snapshot. Data older than 60 seconds is unavailable; a missing snapshot is reported rather than silently falling back to blocked queries. This avoids custom AppArmor socket rules; the legacy AppArmor helper is not needed for this collector. Neither the PTP engine nor Chrony is restarted or reconfigured. Never disable AppArmor or expose the writable PTP management socket to the UI.

Check collector operation with `systemctl status velvet-open-ptp-status.timer` and `journalctl -u velvet-open-ptp-status.service -n 30 --no-pager`.

The services section also detects clock process names and PIDs as a fallback if D-Bus service queries fail. A detected process is not proof of systemd service health or synchronization.

## Verify and troubleshoot

```bash
sudo systemctl status velvet-open-ptp.service
sudo journalctl -u velvet-open-ptp.service -n 50 --no-pager
curl -s http://127.0.0.1:8788/api/status
```

The UI reports unavailable data rather than fabricating a zero offset or a locked state. In particular:

- `MASTER` means a PTP port reports master/server state through management data; it is **not** proof of absolute time accuracy, multicast delivery or client synchronization.
- The NTP offset reflects Chrony's clock estimation; PHC statistics reflect recent local `phc2sys` servo measurements, not an independent time measurement or a remote PTP client's offset. The reported clock-reading delay is not network path delay.
- Hardware timestamping is a NIC capability, not a proof that every timestamp is hardware-generated.
- History is kept in memory (up to 360 dashboard poll points and 1440 distinct PHC measurements). The dashboard plots a shared rolling time window of 10 minutes by default, or 20 minutes via the History selector, remembered in the browser. Both plots use actual measurement timestamps; new data enters at the right and older data leaves at the left. Vertical scales are recalculated from visible measurements only, with automatic display units (ns, µs, ms or s as appropriate). Peaks are not clipped or hidden while in the selected window; the underlying values and export units are unchanged.
- PHC history uses original journal timestamps and backfills recent samples from overlapping collector windows (up to 60 seconds). Repeated polls never create artificial zeroes or discontinuities. The PHC plot breaks when successive timestamps differ by more than 15 seconds for the managed ten-second summary cadence, or 3 seconds for individual one-second measurements. Non-default reporting cadences may need different gap thresholds. The NTP plot also breaks on missing values or long gaps. Export a snapshot using the dashboard. Older history is lost when the service restarts, although recent PHC measurements can be recovered from the journal.
- Configuration displayed includes selected global values and software defaults; live PTP fields are displayed separately. The adopted mode edits only supported global fields; the managed mode owns the complete single-interface profile.
- `/api/health` reports monitoring-process readiness only, not Grandmaster health.

## Development and testing

```bash
node --test
```

Tests use representative synthetic command output and a local HTTP server; they do not prove interoperability with an actual NIC or Grandmaster. Live validation is required on the Ubuntu target.

## Roadmap

- Validate on the reference Ubuntu 26.04 Grandmaster.
- Add persistent history, service-side alerts, TLS and multi-user authentication.
- Validate the fresh-host installer, managed engine and recovery on real Ubuntu hardware; validate controlled migration/recovery on real hardware, extend support for other adopted layouts, and implement automatic leap-second handling.
- Add optional PTP client discovery/telemetry and validate profile-specific behavior.

Original code: MIT. See repository [LICENSE](../LICENSE) and [third-party notices](../THIRD_PARTY.md).
