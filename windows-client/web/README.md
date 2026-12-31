# Windows Client management UI

Development preview, MIT. Runs locally on Windows with Node.js 20 or newer, Windows PowerShell 5.1 and the unchanged Velvet native PTP engine. There are no npm dependencies or third-party web services.

## First use

1. Extract the Windows preview ZIP. Open PowerShell in its directory. Run `node .\web\server.mjs` (do not launch the separate console client at the same time).
2. Visit `http://127.0.0.1:8791`. The dashboard is local-only; use RDP to access it remotely, not port forwarding or a public bind. The per-launch administrator token is printed in the PowerShell window; do not share it. The token exists in browser memory only after unlock, and Lock removes it.
3. Unlock, refresh the read-only Windows inventory, select the connected adapter and PTP domain, and save. Start in Monitor only mode. Wait until valid samples arrive. The UI distinguishes stopped, waiting/stale, acquiring, monitoring and active discipline. It does not declare independently verified synchronization.
4. For active clock discipline, close a stopped management server and reopen PowerShell as Administrator. Stop W32Time yourself only if this is a dedicated authorized test host, check existing UDP 319/320 listeners and do not enable shared ports unless intentionally testing coexistence. Save active mode and confirm at Start. The app never changes service startup settings, network adapters, drivers, firewall rules or other processes. A clock step of one second or more is disabled (`-x`).
5. To stop, use Stop client and wait for confirmation. A harmless test executable validates the private console Ctrl+C path. Live ptpd active-mode shutdown and clock release must still be field-tested. No forced process kill is implemented. If graceful stop is not confirmed or the supervisor goes away, verify `ptpd` and clock adjustment manually before doing anything else; do not start a second engine.

The engine is started explicitly by the management server, not by the browser. Closing the browser leaves the managed client running. Ctrl+C in the management PowerShell requests normal shutdown of the client first; if that cannot be confirmed the server remains running. If the management process is abruptly killed, its supervisor attempts a graceful stop when its input closes; power failure or forced termination are not safe clock-release mechanisms. The application is not yet a Windows service and does not start on boot.

## Data and logs

Default data directory: `%LOCALAPPDATA%\Velvet\OpenPTP\WindowsClient`. Configuration (`config.json`) is saved atomically, each run has a unique persistent log file in `logs`, and the dashboard exposes the last 300 lines and download of the full current run log after unlock. Older logs remain on disk. A process lock prevents two managers sharing the same data directory. After an abnormal crash, only remove `management.lock` manually after confirming that the previous management process and any ptpd engine have stopped. Never remove an active lock.

`VELVET_PTP_ENGINE` can point at a locally built `ptpd.exe` (by default it is beside `web/`); `VELVET_PTP_PORT` can select an unused local port from 1024–65535; `VELVET_PTP_DATA` can set the data directory. These are local operator-controlled environment variables, not web API settings. All mutations require the per-launch bearer token and same-origin local requests. No CORS or public listener is enabled. Local Windows users who can access the loopback dashboard can see read-only telemetry; access from untrusted shared stations is not supported. Use an appropriately protected local user profile/data directory.

Measurements: valid CSV samples use µs for delay/offset and ppm for engine drift; the latest native status is stale after 5 s in this preview (suitable for the current 1 s Sync profile, not all PTP profiles). Zero/invalid path delay and offsets ≥1 s are marked as acquisition rather than lock; the chart deliberately omits those measurements. The original logs retain the raw values. RXDIAG counters are per diagnostic interval; clock/inventory figures are snapshots refreshed on demand. The timestamp capability report is read-only and the receive timestamps are still software timestamps. The UI is not an independent time-accuracy measurement instrument.

## Validation

Run `node --test` from `web/`. Tests validate CSV/units, invalid and stale samples, configuration and preflight, process ownership and graceful-stop handling with mock subprocesses, loopback HTTP authorization/origin/Host restrictions, and on Windows the isolated-console stop mechanism using a harmless .NET console probe. No test starts ptpd or changes clock/network configuration. Physical link and Grandmaster interruption, long-duration accuracy, active-mode clock release and Dante remain pending controlled field tests.
