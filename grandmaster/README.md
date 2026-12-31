# Velvet Open PTP Grandmaster — v0.2.0 preview

A web dashboard for an existing LinuxPTP Grandmaster and Chrony reference. Monitoring runs as a separate, unprivileged service. Optional local management supports reviewed PTP edits, Velvet-managed Chrony sources and controlled Grandmaster service actions. It does not automatically provision or modify the clock engine.

## Requirements

- Ubuntu Linux (initial target: 26.04) with an already configured and working LinuxPTP Grandmaster / Chrony installation.
- Node.js 20+ available as `/usr/bin/node`, `pmc`, `chronyc`, `ethtool`, `systemctl`.
- An accessible LinuxPTP read-only management socket, typically `/var/run/ptp4lro`.
- Read access to the actual ptp4l configuration file (do not make a sensitive configuration file world-readable; use the overrides in `dashboard.env` instead).

## Install on an existing Grandmaster

```bash
sudo apt install nodejs git
git clone https://github.com/Velvet-Circuits/Velvet_Open_PTP.git
cd Velvet_Open_PTP/grandmaster
sudo bash deploy/install.sh
sudo bash deploy/enable-status-monitoring.sh
```

The installer installs and starts only the `velvet-open-ptp.service` dashboard; it preserves existing dashboard configuration on reinstall. The separate opt-in status helper enables live PTP and systemd monitoring; see below for its permission model. Neither script restarts or modifies the PTP engine or Chrony. They do not install or replace their packages. Verify the prerequisites manually. On a new test host, packages can be installed with `sudo apt install linuxptp chrony ethtool nodejs git`; Grandmaster/PHC provisioning and profile validation still require a separate setup. Do not run that package command to replace an already configured time service in production.

By default the UI listens on localhost, port **8788**. For a remote workstation, use an SSH tunnel (recommended for the preview):

```bash
ssh -L 8788:127.0.0.1:8788 USER@GRANDMASTER_IP
```

Then open `http://127.0.0.1:8788` in a browser. Alternatively, on the initial installation, explicitly select a management-interface address with `sudo bash deploy/install.sh --listen 192.0.2.10` (replace the example address with the actual address). Do not expose the unauthenticated **monitoring** interface to the Internet. On an existing installation edit `/etc/velvet-open-ptp/dashboard.env` and restart only `velvet-open-ptp`.

## Optional configuration and service control

Enable only on a trusted host during a maintenance window:

```bash
sudo bash deploy/enable-management.sh
sudo cat /etc/velvet-open-ptp/admin-token
```

The helper installs a socket-activated root broker, a dedicated socket group and a dashboard systemd drop-in; it restarts only the dashboard. It does not edit clock configurations or start/stop PTP or Chrony. The broker binds only a local Unix socket with mode 0660, uses a fixed action allowlist, requires a random 256-bit admin token, has `NoNewPrivileges=yes` and an empty capability bounding set. The root UID can still write the supported root-owned configuration files and control the selected PTP service. The UI remains a dynamic non-root user. The token is stored in a root-only file; do not share it. Browser administration is loopback-only; for remote access tunnel the administration listener:

```bash
ssh -L 8789:127.0.0.1:8789 USER@GRANDMASTER_IP
```

Open `http://127.0.0.1:8789/#configuration`, enter the admin token and review the current fields. The token is not stored in browser storage, URLs or cookies. Locking or reloading the page clears it from the UI; the local token remains valid until replaced. Do not forward the browser's admin port onto a network or expose it through a public proxy. The administration API rejects remote and cross-origin requests. Monitoring remains read-only and available on its existing binding.

- Scan all detected network interfaces and inspect hardware timestamping support without selecting or changing the active NIC.
- Edit priority1/priority2 and supported log intervals. Domain, interface, transport, delay mechanism and clock quality are intentionally read-only on adopted installs because external scripts can depend on them. Fields with duplicate or per-port definitions are not editable.
- Add up to eight Velvet-managed NTP sources (one optional preferred source); other Chrony sources are untouched. Requires an existing root-controlled `sourcedir /etc/chrony/sources.d` directive. The broker writes only `velvet-open-ptp.sources`, then invokes `chronyc reload sources`.
- Preview changes before explicit confirmation. File revisions are checked again at apply time. A PTP edit restarts the designated service and checks for a live MASTER port; failure attempts to restore the previous file and restart the old configuration. This checks management state, not independent clock accuracy or client lock. NTP reload does not guarantee that the new server is selected or synchronized.
- Root-owned backups are kept at `/var/lib/velvet-open-ptp-admin/last-backup.json` (last transaction only). Restore is allowed only if the current revision still matches. Backups preserve file content and permissions; manual review is required after a crash, concurrent external edit or rollback failure. Stop/restart intentionally interrupts PTP. Never use these controls during a live production without a planned maintenance window.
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
- History is kept in memory (up to 360 collection cycles); export a snapshot using the dashboard. Data is lost when the service restarts.
- Configuration displayed includes selected global values and software defaults; live PTP fields are displayed separately. Optional management edits only the supported global fields, not per-port configuration.
- `/api/health` reports monitoring-process readiness only, not Grandmaster health.

## Development and testing

```bash
node --test
```

Tests use representative synthetic command output and a local HTTP server; they do not prove interoperability with an actual NIC or Grandmaster. Live validation is required on the Ubuntu target.

## Roadmap

- Validate on the reference Ubuntu 26.04 Grandmaster.
- Add persistent history, service-side alerts, TLS and multi-user authentication.
- Validate optional local configuration broker and recovery on real Ubuntu hardware; add a complete clean-host installer and a coordinated domain/NIC/profile editor that owns the corresponding phc2sys lifecycle.
- Add optional PTP client discovery/telemetry and validate profile-specific behavior.

Original code: MIT. See repository [LICENSE](../LICENSE) and [third-party notices](../THIRD_PARTY.md).
