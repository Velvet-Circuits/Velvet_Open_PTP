# Velvet Open PTP — Windows client

**0.1.4 development preview (source).** A native Windows PTPv2 client built from the PTPSync/ptpd engine, with the cumulative Velvet Circuits fixes and diagnostics. The native engine is unchanged from 0.1.0; the local [Windows Web UI](web/) introduced in 0.1.1 runs as a separate Node.js management process. Version 0.1.2 fixes uncertain supervisor launch handling: when a native launch or exit cannot be confirmed, management retains its lock and refuses restart rather than assuming the engine is stopped. Version 0.1.3 aligns the dashboard with the Linux client and adds persistent measurement history, selectable time ranges, exact sample statistics, events and authenticated CSV export. Version 0.1.4 adds machine-wide setup and an elevated launcher that handles Windows Time stop/restart. PTP-only operation and the native clock-control safeguards are unchanged. It is not the PTPSync Windows service or its management application.

## Web UI quick start

Install Node.js 20+ (no npm dependencies). On a Windows x64 test computer, use the unsigned preview setup from the [release page](https://github.com/Velvet-Circuits/Velvet_Open_PTP/releases) (choose the matching Windows release when published) after verifying its checksum, then open Windows PTP Client from the Start menu and approve UAC. Setup installs into Program Files, stops Windows Time without changing its startup type, and starts Windows Time on uninstall. The installed launcher stops Windows Time again if Windows has restarted it. You must still explicitly start PTP; the installer or launcher never starts the PTP engine. For monitoring without affecting Windows Time, use the portable ZIP instead. Do not bypass OS security warnings. Alternatively, extract the appropriate preview ZIP, open Windows PowerShell, and run from the extracted directory:

```powershell
node .\web\server.mjs
```

Open **http://127.0.0.1:8791**. Copy the per-launch admin token displayed in PowerShell into Configuration to unlock controls. Refresh the adapter inventory, select a connected NIC and domain, save, then start in **Monitor only** mode first. Start and stop are explicit; closing the browser never stops the engine. Active clock synchronization still requires elevation, a stopped W32Time service, and confirmation. The installed launcher handles the elevation and service stop; portable users manage them explicitly. See [Web UI instructions](web/README.md) for log persistence, the private-console Ctrl+C mechanism, safety limits, and troubleshooting.

## Installer upgrade and removal (0.1.4)

This release moves the installed program into `%ProgramFiles%\Velvet Open PTP Windows Client` so elevated code is not loaded from a per-user-writable application directory. One-time migration from 0.1.1–0.1.3: stop the PTP engine and management server gracefully, then uninstall the older per-user preview from Windows Installed apps before installing 0.1.4. The older uninstaller does not remove user configuration or logs; setup does not execute an untrusted per-user uninstaller with elevation. Use the same Windows administrator account as previously so the existing local data directory remains available. A standard user supplied with another administrator's credentials runs under that account and does not share the original user's data directory.

The new installer requires administrator approval, a supported Node.js 20+ installation in Program Files and an enabled Windows Time service (manual or automatic startup configuration). It checks that no PTP engine or possible client management server is running before changing W32Time. The elevated launcher requires UAC each launch, checks the protected installed runtime and stops Windows Time again if the OS restarted it. The uninstall routine refuses while an engine or management server is running and starts Windows Time before removing the installed files; it leaves the original startup configuration intact. A failed fresh install attempts to restore the previous running/stopped state. Service failures are reported, not bypassed. The machine may be unsynchronized between installation and explicit PTP start; only use this installer on dedicated, authorized PTP client computers. If group policy or a trigger starts W32Time later, the engine preflight still refuses active synchronization when it detects the service running. The app does not override Windows policy, permanently disable W32Time, or suppress UAC. Abrupt power failure/forced setup termination cannot guarantee rollback.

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
