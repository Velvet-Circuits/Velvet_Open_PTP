# Velvet Open PTP Grandmaster — v0.1.3 preview

A read-only web dashboard for an existing LinuxPTP Grandmaster and Chrony reference. It runs as a separate, unprivileged service. This release neither provisions the PTP engine nor changes the clock, the network interface, PTP/NTP configuration or PTP service state.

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
```

The installer installs and starts only the `velvet-open-ptp.service` dashboard; it preserves existing dashboard configuration on reinstall and **does not restart or modify the PTP engine or Chrony**. It does not install or replace their packages. Verify the prerequisites manually.

By default the UI listens on localhost, port **8788**. For a remote workstation, use an SSH tunnel (recommended for the preview):

```bash
ssh -L 8788:127.0.0.1:8788 USER@GRANDMASTER_IP
```

Then open `http://127.0.0.1:8788` in a browser. Alternatively, on the initial installation, explicitly select a management-interface address with `sudo bash deploy/install.sh --listen 192.0.2.10` (replace the example address with the actual address). Do not expose the unauthenticated preview to the Internet. On an existing installation edit `/etc/velvet-open-ptp/dashboard.env` and restart only `velvet-open-ptp`.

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
| `VELVET_PHC_SNAPSHOT` | `/run/velvet-open-ptp-phc/latest.json` | Filtered local PHC measurement file from isolated collector |
| `VELVET_PHC_LOG` | `0` | Legacy direct journal access (normally leave disabled) |

### Enable PHC monitoring (optional)

```bash
sudo bash deploy/enable-phc-monitoring.sh
```

This explicitly enables a separate, network-isolated systemd timer and collector, which reads `phc2sys` journal entries and publishes only parsed measurements in a local JSON file every ten seconds. The collector runs as a dedicated, non-login system user (`velvet-ptp-phc`) and has journal access only within its unit; the web UI does not need it. Re-running the helper migrates the private runtime directory created by v0.1.2 on systemd 258+. Neither the PTP engine nor `phc2sys` is restarted or reconfigured. Leave `VELVET_PHC_LOG=0` unless deliberately using the legacy direct journal access method.

Both individual servo offset samples and `phc2sys -u` summary statistics are supported. The latter display RMS offset, maximum absolute offset and frequency correction (ppb), with reading-delay statistics. RMS and maximum are nonnegative measures, not signed offsets. A sample older than 60 seconds is considered unavailable. If several clocks are reported, the monitored interface is preferred and ambiguous samples are not shown.

The read-only socket may be blocked by local file permissions or AppArmor. On Ubuntu 26.04, if the kernel log reports `profile="ptp4l" operation="sendmsg"` denied on `/run/velvet-open-ptp/p-*/c`, run the explicitly opt-in helper from the repository:

```bash
sudo bash deploy/allow-ptp-apparmor.sh
```

The helper only adds permission to reply to the dashboard's narrowly scoped private client socket, preserves existing local rules and reloads the ptp4l AppArmor profile without restarting the Grandmaster. It refuses to modify an unexpected profile layout. Never disable AppArmor or expose the writable PTP management socket to the UI.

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
- Configuration displayed includes selected global values and software defaults; live PTP fields are displayed separately. Per-port configuration is not edited in this preview.
- `/api/health` reports monitoring-process readiness only, not Grandmaster health.

## Development and testing

```bash
node --test
```

Tests use representative synthetic command output and a local HTTP server; they do not prove interoperability with an actual NIC or Grandmaster. Live validation is required on the Ubuntu target.

## Roadmap

- Validate on the reference Ubuntu 26.04 Grandmaster.
- Add persistent history, configurable alerts and authenticated access.
- Implement configuration changes only through an explicitly privileged, validated backend with backup/rollback and confirmation before restarting the PTP engine.
- Add optional PTP client discovery/telemetry and validate profile-specific behavior.

Original code: MIT. See repository [LICENSE](../LICENSE) and [third-party notices](../THIRD_PARTY.md).
