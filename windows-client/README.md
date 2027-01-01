# Velvet Open PTP — Windows client

**0.1.11 development preview (source).** A native Windows PTPv2 client built from the PTPSync/ptpd engine, with the cumulative Velvet Circuits fixes and diagnostics. The native engine now includes the 0.1.9 E2E time-scale correction; the local [Windows Web UI](web/) introduced in 0.1.1 runs as a separate Node.js management process. Version 0.1.2 fixes uncertain supervisor launch handling: when a native launch or exit cannot be confirmed, management retains its lock and refuses restart rather than assuming the engine is stopped. Version 0.1.3 aligns the dashboard with the Linux client and adds persistent measurement history, selectable time ranges, exact sample statistics, events and authenticated CSV export. Version 0.1.4 adds machine-wide setup and an elevated launcher that handles Windows Time stop/restart. Version 0.1.5 adds explicit Windows Time NTP-only and PTP-preferred fallback policies with serialized writer handover. Version 0.1.8 aligns corrected E2E forward/reverse observations and gates clock correction until a positive path delay is available. It is not the PTPSync Windows service or its management application.

## Web UI quick start

Install Node.js 20+ (no npm dependencies). On a Windows x64 test computer, use the unsigned preview setup from the [release page](https://github.com/Velvet-Circuits/Velvet_Open_PTP/releases) (choose the matching Windows release when published) after verifying its checksum, then open Windows PTP Client from the Start menu and approve UAC. Setup installs into Program Files, stops Windows Time without changing its startup type, and starts Windows Time on uninstall. The installed launcher stops Windows Time again if Windows has restarted it. You must still explicitly start PTP; the installer or launcher never starts the PTP engine. For monitoring without affecting Windows Time, use the portable ZIP instead. Do not bypass OS security warnings. Alternatively, extract the appropriate preview ZIP, open Windows PowerShell, and run from the extracted directory:

```powershell
node .\web\server.mjs
```

Open **http://127.0.0.1:8791**. Copy the per-launch admin token displayed in PowerShell into Configuration to unlock controls. Refresh the adapter inventory, select a connected NIC and domain, save, then start in **Monitor only** mode first. Start and stop are explicit; closing the browser never stops the engine. Active clock synchronization still requires elevation, a stopped W32Time service, and confirmation. The installed launcher handles the elevation and service stop; portable users manage them explicitly. See [Web UI instructions](web/README.md) for log persistence, the private-console Ctrl+C mechanism, safety limits, and troubleshooting.

## Automatic PTP/NTP handover (0.1.5 preview)

The default remains **PTP only**, including the previous monitor-only mode. Choose **NTP only** or **PTP preferred · NTP fallback** in the authenticated Web UI, with actively discipline Windows clock selected. Choose the trusted primary peer and optional secondary peer. This preview uses Windows Time (W32Time), not a new SNTP servo. Starting/stopping synchronization does not edit Windows Time settings; v0.1.7 provides an explicit, separate peer configuration action. The local inventory shows its configured peers. The entered peer list must match the existing manual NTP client configuration exactly (client mode flags include 0x8, Type=NTP, NtpClient enabled, NtpServer disabled, Manual/Automatic startup). Domain-joined or policy-managed Windows Time configurations are refused. On a standalone machine-wide installation with an existing manual NTP client role, use the Web UI peer configuration described below; unsupported environments require approved Windows administration. No default/public NTP peer is added automatically.

* PTP preferred first starts ptpd with adjustment disabled. Three distinct fresh valid samples from the same Grandmaster spanning at least two seconds permit active PTP. Software monitor estimates must be valid (positive path delay and absolute offset < 1 second); a large initial offset may require NTP alignment.
* Active PTP loss (stale/invalid samples for five seconds, a fresh non-slave state, changed GM, or native exit) releases the PTP process gracefully. The acquisition grace period is 20 seconds. Holdover begins; if PTP does not stay qualified, start W32Time after the configurable loss timeout (30 s default). If no master is available initially, the same timer applies.
* NTP runs only after ptpd exit and W32Time stopped state are confirmed. A new monitor-only ptpd may run alongside W32Time to qualify PTP without writing the clock. Return to active PTP requires a consistent qualified GM for the recovery interval (60 s default); stop and wait for monitor and Windows Time before starting the active engine.
* NTP-only starts W32Time without a PTP process or adapter selection. Stop releases the owned Windows Time service; installation still intentionally leaves it stopped until uninstall, which resumes Windows Time.
* The supervisor checks process ownership and W32Time state on a periodic timer (nominal two seconds plus command latency). It does not impose a kernel lock against external privileged writers. Any unconfirmed stop or external writer conflict blocks handover; no processes are forcibly killed. An abrupt management/host termination may leave W32Time running or a stale lock: verify both services/processes before recovery. Only use on dedicated authorized timing clients, not domain controllers or production clocks.
* W32Time reports its selected source, stratum, synchronization freshness, phase offset and root dispersion separately from PTP estimates. An unexpected source stops the policy; local free-running/CMOS is unverified, not NTP lock. English status labels currently required for numeric verification; localized or stale telemetry is never reported as verified. NTP synchronization uses existing Windows Time correction policy (which may slew or step); NTP packets are not authenticated in this preview. The graph and CSV keep native PTP and NTP estimates separate; PTP monitor measurements are not proof of clock discipline or absolute accuracy.

Field-test off-air: first NTP-only against an approved existing NTP peer; stop and confirm W32Time stopped. Select PTP preferred, start with a healthy GM, remove the GM reference (not the management-network connection), check PTP exit, wait 30 s, check Windows Time running and a verified NTP source. Restore the GM, wait 60 s of continuous qualified observations, confirm Windows Time stopped before PTP adjustment. Test unreachable NTP, flapping GM, graceful stop, reinstall and uninstall. Use the archive events and independent timing references. Automatic tests mock the Windows Time service and writer ownership, not actual service synchronization, hardware performance or holdover accuracy.

## Installer upgrade and removal (0.1.4 and newer)

This release moves the installed program into `%ProgramFiles%\Velvet Open PTP Windows Client` so elevated code is not loaded from a per-user-writable application directory. One-time migration from 0.1.1–0.1.3: stop the PTP engine and management server gracefully, then uninstall the older per-user preview from Windows Installed apps before installing 0.1.4. The older uninstaller does not remove user configuration or logs; setup does not execute an untrusted per-user uninstaller with elevation. Use the same Windows administrator account as previously so the existing local data directory remains available. A standard user supplied with another administrator's credentials runs under that account and does not share the original user's data directory.

The new installer requires administrator approval, a supported Node.js 20+ installation in Program Files and an enabled Windows Time service (manual or automatic startup configuration). It checks that no PTP engine or possible client management server is running before changing W32Time. The elevated launcher requires UAC each launch, checks the protected installed runtime and stops Windows Time again if the OS restarted it. The uninstall routine refuses while an engine or management server is running and starts Windows Time before removing the installed files; it leaves the original startup configuration intact. A failed fresh install attempts to restore the previous running/stopped state. Service failures are reported, not bypassed. The machine may be unsynchronized between installation and explicit PTP start; only use this installer on dedicated, authorized PTP client computers. If group policy or a trigger starts W32Time later, active PTP preflight and the periodic management guard refuse or request graceful stop rather than knowingly continuing with a competing writer. The app does not override Windows policy, permanently disable W32Time, or suppress UAC. Abrupt power failure/forced setup termination cannot guarantee rollback.

## Features and scope

- UDP/IPv4, E2E, slave-only launcher with configurable adapter GUID and PTP domain (default 10, matching the Velvet Linux Grandmaster).
- Signed time arithmetic and E2E path-delay validation; correct signed ppb-to-Windows clock adjustment and release on normal shutdown.
- Bounded Sync/Follow_Up cache, including reversed arrival order, sequence rollover, duplicate rejection and parent/state changes. Clock steps invalidate cached receive timestamps.
- Nonblocking Winsock sockets, cleanup of unsuccessful initialization, bounded 200 ms receive waits, monotonic timers, 2 s initialization retries, and multicast rejoin in LISTENING after the larger of 30 seconds or the announce timeout. The earlier fixed 15 s Sync watchdog from the lab build is intentionally not carried forward: high-interval PTP profiles must not trigger premature recovery. An Announce-without-Sync watchdog is future work.
- CSV status, flushed diagnostic logging (`RXDIAG`), precise UTC API selection (`TSCLOCK`) and read-only timestamp capability reports (`TSCAP`).
- **Software timestamps only**: the event receive timestamp is sampled in user space before `recvfrom`. The capability probe does not enable NIC timestamps or prove timing accuracy. Hardware timestamping, PCAP validation and full PTP profile conformance remain future work.

## Build from source

Requirements: Windows, Node.js 20+, Python 3.10+, Git, Visual Studio 2022 Build Tools with MSVC C++ x86/x64 and a Windows SDK with timestamp capability declarations (10.0.19041 or newer). From the repository:

```powershell
cd windows-client
python build.py --arch both
```

The build fetches the exact upstream PTPSync v1.1.2 commit `6b5b58dcaf363da5ac5a27731696905c38e4be6d`, verifies each required Git blob and the patch SHA-256, applies the patch with `git apply --check` first, and builds both x64 and Win32. For offline work supply `--source C:\path\to\pristine\PTPSync`; unchanged raw bytes are required (`core.autocrlf=false`). Each invocation creates a separate build directory and never overwrites an earlier package. A compiler build is reproducible in source/configuration, not necessarily bit-for-bit across SDK/toolchain versions.

Six native regression suites run before packaging: signed delay arithmetic and E2E, mocked clock adjustment and UTC API selection, ephemeral UDP loopback, pair-cache replay, actual pair handlers, and actual protocol recovery state machine. The Web UI also runs its JavaScript tests and a private-console Ctrl+C test using a harmless synthetic executable. They do not run the live PTP engine, alter the system clock, or change network configuration. The package includes `ptpd.exe`, launcher, Web UI source and tests, notices, build provenance, SHA-256 and native test reports. Extract the ZIP to a directory before running.

## Run (Windows PowerShell 5.1 or later)

Identify the interface on the target PC:

```powershell
Get-NetAdapter | Select-Object Name, InterfaceDescription, InterfaceGuid, Status
```

Use the GUID of the correct adapter (replace the example GUID). By default the launcher **does not discipline the clock**:

```powershell
.\Start-VelvetPTP.ps1 -InterfaceGuid '{00000000-0000-0000-0000-000000000001}' -Domain 10
```

For active synchronization, open an elevated Windows PowerShell, explicitly stop any existing conflicting clock discipline, and add `-AdjustClock`. The launcher refuses active adjustment while W32Time is running; it will never stop it automatically. It also refuses another ptpd instance or existing UDP 319/320 listeners by default. `-AllowSharedPorts` permits an intentional coexistence experiment (e.g. Dante), but port sharing can impair delivery; it does not stop any process. Use `-LegacyTimestamp` for an A/B software-clock timestamp test. The launcher passes `-x` to avoid stepping offsets of one second or more; align the initial time separately if needed.

Use Ctrl+C for normal shutdown. If the process is killed or crashes, the last Windows clock-frequency correction may remain active; verify clock adjustment ownership before restarting. Logs are retained in `logs/` and contain local interface information; do not share raw logs publicly without review.

## Validation and contribution history

Upstream independent PRs: [#6 signed arithmetic](https://github.com/GridProtectionAlliance/PTPSync/pull/6), [#7 E2E validation](https://github.com/GridProtectionAlliance/PTPSync/pull/7), [#8 two-step pairing](https://github.com/GridProtectionAlliance/PTPSync/pull/8), [#9 network recovery](https://github.com/GridProtectionAlliance/PTPSync/pull/9). This component also retains the lab v0.6 clock-frequency correction, safe startup/shutdown, log flushing and read-only timestamp diagnostics. These are development changes, not an upstream release or endorsement.

Before production use: validate power cycling/loss of the Grandmaster and physical link on a controlled host; check recovery, offsets, frequency correction and completeness of logs for at least 48 hours; compare against an independent timestamp reference. Client-reported offsets alone are not proof of absolute clock accuracy.

## License

The build tooling, launcher and original Velvet contributions are MIT-licensed. The fetched engine and derivative sources retain their respective upstream notices and licenses (PTPSync MIT, ptpd BSD-style and freegetopt's own license); see the repository's `THIRD_PARTY.md`. The upstream sources are fetched rather than vendored in full, and the redistribution ZIP includes the applicable notice files.

Version 0.1.6 aligns the precision graphs and statistics with Linux client 0.2.8; see the [Web UI documentation](web/).

## Configure Windows Time from the Web UI (0.1.7 preview)

1. Stop the managed client and wait for confirmed stopped state. W32Time and every ptpd process must be stopped. Unlock the local administrator controls.
2. Select **PTP preferred · NTP fallback** or **NTP only**; enter the trusted primary and optional distinct secondary. Save the profile. No Windows settings change on Save.
3. Optionally select **Test NTP peers** to send one ordinary UDP/123 NTP request to each saved peer. A matching synchronized-server reply indicates reachability only, not clock accuracy, authentication or guaranteed Windows Time selection. Offline peers may still be configured.
4. Select **Configure Windows Time**, review the actual existing manual peer list and proposed list, and explicitly confirm. The stopped Windows Time client's existing `NtpServer` REG_SZ value is updated and read back; the primary uses 0x8 (client), the optional secondary 0xA (client + fallback-only). No service is started and no time is changed by configuration. Start the selected clock policy separately when ready. The service reads the updated registry configuration on its next start.

This action is limited to the elevated machine-wide Program Files installation with a valid setup marker, standalone computer, no Windows Time Group Policy, Type=NTP, NtpClient enabled, NtpServer disabled, Manual/Automatic startup, and no unsupported additional input provider. It does not convert other Windows Time roles, change service startup settings, override Group Policy or stop an external process. The portable ZIP can use an already configured manual peer list, but cannot edit it.

Before the first actual peer change, Velvet journals the exact original registry string under the existing protected HKLM setup ownership key. Subsequent changes and upgrades preserve that original; interrupted writes retain the journal. A stale preview, missing confirmation, unknown peer value, failed verification or unconfirmed clock ownership blocks further automatic changes. Uninstall checks for external edits before stopping Windows Time, restores and verifies the original peer value while stopped, then starts W32Time through the existing lifecycle helper. An unexpected external value or policy change refuses automatic restoration and uninstall rather than overwrite it; review the diagnostic and retain the protected backup. Do not downgrade to older installers while the peer backup is active.

For field validation, test a local trusted primary and an optional independent secondary with compatible UTC/leap behavior, including loss/recovery, cancellation, reconfiguration, and uninstall. The fallback selection is Windows Time's responsibility and is not instantaneous. Configure only on a dedicated authorized test machine. No default NTP peer is added automatically.


## E2E recovery and acquisition (0.1.8 preview)

On Windows, the application records the Delay_Req software transmit timestamp immediately before send and matches its sequence, parent and response. The corrected forward leg is interpolated between completed Sync observations bracketing the local request transmission time; the Delay_Resp correction is applied once. Exchanges lacking a bracket, with a nonpositive or excessive result, or across a timestamp discontinuity are discarded. The first valid path delay seeds the filter. A previous valid estimate is retained through isolated rejects, but expires after 30 seconds; the profile in this preview expects Sync at least every 10 seconds and regular Delay_Req responses (tested target: 1 s / 8 s). The servo does not integrate or write corrections until a valid estimate is acquired. This remains software timestamping: queue latency, path asymmetry, and scheduling jitter can still cause measurement error or negative samples.

In automatic PTP/NTP mode the active PTP acquisition phase allows up to 60 seconds with continued fresh Sync telemetry from the qualified grandmaster. Absence of the first sample is still bounded by 20 seconds; after raw samples arrive a 5-second gap or parent change releases the writer. Once a qualified sample arrives the existing 5-second validity watchdog applies. No change to exclusive writer handover. The dashboard identifies acquisition separately and does not present an offset exceeding 1 ms as green.

Field validation: test cold start, stop/restart the grandmaster while Windows Time is active, and compare E2EDIAG acceptance/rejections and time to first valid delay on X710 and Dell 3930 Rack. Native/CI regression tests are synthetic and are not an independent time-accuracy measurement.

## E2E time-scale correction (0.1.9 preview)

The 0.1.8 Windows pre-send Delay_Req timestamp remained in UTC while Sync receive timestamps and the master's Delay_Resp receipt timestamp used the PTP time scale. With a 37 s UTC offset, every E2E request could predate the available Sync bracket and be rejected. The same conversion using the selected master's `currentUtcOffset` now applies to receive and pre-send timestamps. A changed advertised offset invalidates cached pairs and path estimates. Rejection diagnostics distinguish missing brackets, expired exchanges and excessive results; positive-delay validation and the no-writer acquisition gate remain unchanged.

A native dispatcher regression uses synthetic raw UTC timestamps and PTP master timestamps with realistic ~379 ms phase error, including offsets 37, 38, 0 and -5 s and an offset change during an outstanding request. Real Windows synchronization and recovery still require off-air field validation.


## Optional fast initial synchronization (0.1.10 preview)

Disabled by default (including upgraded configurations). For active PTP, select **Fast initial synchronization** in the Web UI, set the initial step threshold (50–500 ms, default 100 ms), save, and separately confirm the potential forward/backward clock discontinuity on Start. This is not a continuous step mode. The native engine must see two positive, consistent E2E delays (at most 5 ms), five consistent Sync observations spanning at least 3.5 seconds, an unchanged parent/time scale and an offset at or above the threshold but strictly below one second. A bounded 60-second monotonic window applies. Windows Time must still be stopped at the instant of the attempted clock write. Authorization is consumed on the first attempt, successful or not. The Windows API has millisecond resolution; after a step, cached timestamp pairs, path delay and servo state are invalidated and the engine reacquires delay before normal slew. Larger offsets, normal operation, monitor-only, NTP-only, and automatic recovery after PTP loss/fallback do not use fast stepping. The managed policy allows one bounded post-step acquisition period, not repeated extensions. Avoid enabling during live broadcast or any application requiring continuous wall-clock time. Native FASTSTEP diagnostics and history show armed, skipped, failed or applied status (signed correction). No live clock is changed by the regression suites; physical acquisition timing still needs validation.


## Dashboard quality overview (0.1.11 preview)

The Windows dashboard follows the Linux dashboard's synchronization overview, with platform-appropriate software timestamp measurements. The four top metrics are **System → Grandmaster offset**, **P95 absolute offset**, **Mean path delay** and **PTP domain** (including the current port state). The P95 is the nearest-rank 95th percentile of the absolute, original valid PTP offset samples in the latest 60-second monotonic window of the current contiguous measurement segment. It requires a full 60 seconds with a fresh valid observation and at least 10 samples; until then the tile reports collection progress. Restarts, invalid samples, loss of freshness, grandmaster/state changes and an initial clock step invalidate the applicable window; never combine archived sessions, NTP samples or chart buckets. The history time range does not affect the overview P95. The P95 has its own tolerance color. The reported PTP quality indicator compares the latest fresh offset to the chart's selected tolerance (default ±10 µs), and only indicates within-target for the active PTP writer; it is not an independent time-accuracy or lock guarantee. NTP-only, monitor-only, acquisition, holdover, stale and stopped states are labeled distinctly. NTP telemetry remains separate; PTP monitor estimates while NTP writes are labeled as such. Current engine-reported frequency correction, selected-history correction statistics and managed-session uptime move to **Diagnostics → Clock servo diagnostics**. No change to native servo, clock adjustment, writer handover or history archive format.
