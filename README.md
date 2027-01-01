# Velvet Open PTP

**Precision time synchronization for everyone.**

A free, open-source PTP management and monitoring project by Velvet Circuits, developed by MediaNews S.r.l.

## Components

| Component | Status |
| --- | --- |
| [Grandmaster for Linux](grandmaster/) | v0.3.7 development preview - adopted or managed installation, monitoring and local configuration |
| [PTP client for Windows](windows-client/) | v0.1.4 development preview - native client, local Web UI, persistent history, elevated setup, software timestamps and recovery |
| [PTP client for Linux](linux-client/) | v0.1.0 development preview - read-only telemetry, NIC discovery and client profile generation |
| Network monitoring tools | Planned |

The Grandmaster dashboard works alongside an existing LinuxPTP and Chrony installation, or can provision a new managed LinuxPTP/Chrony test host. It does not replace or reimplement the PTP engine.

The Windows client uses the upstream PTPSync/ptpd engine with consolidated Velvet fixes and a reproducible source build. Its local Web UI and console launcher default to monitor-only; active clock adjustment is opt-in. The Windows and Linux components can run independently.

## License

Original Velvet Open PTP source code is released under the MIT License (see `LICENSE`). LinuxPTP, Chrony and other separately installed system programs retain their own licenses. They are not bundled in this repository. The Windows build fetches pinned upstream source and preserves its relevant licenses and notices. See [third-party notices](THIRD_PARTY.md).

This project is not affiliated with or endorsed by the LinuxPTP, Chrony or PTPSync projects. Professional timing performance must be independently measured and validated against the required PTP profile.
