# Velvet Open PTP

**Precision time synchronization for everyone.**

A free, open-source PTP management and monitoring project by Velvet Circuits, developed by MediaNews S.r.l.

## Components

| Component | Status |
| --- | --- |
| [Grandmaster for Linux](grandmaster/) | v0.3.3 development preview - adopted or managed installation, monitoring and local configuration |
| PTP client for Windows | In development; not yet published here |
| Network monitoring tools | Planned |

The Grandmaster dashboard works alongside an existing LinuxPTP and Chrony installation, or can provision a new managed LinuxPTP/Chrony test host. It does not replace or reimplement the PTP engine.

## License

Original Velvet Open PTP source code is released under the MIT License (see `LICENSE`). LinuxPTP, Chrony and other separately installed system programs retain their own licenses. They are not bundled in this repository. See [third-party notices](THIRD_PARTY.md).

This project is not affiliated with or endorsed by the LinuxPTP or Chrony projects. Professional timing performance must be independently measured and validated against the required PTP profile.
