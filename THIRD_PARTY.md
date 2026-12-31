# Third-party software

Velvet Open PTP is a separate application. The Linux component runs standard system programs through their documented command-line interfaces and uses the LinuxPTP read-only Unix-domain management socket. No LinuxPTP or Chrony source code or binaries are included here.

| Software | Purpose | Upstream license/source |
| --- | --- | --- |
| LinuxPTP (`pmc`, `ptp4l`, `phc2sys`) | PTP engine and management | [LinuxPTP](https://linuxptp.nwtime.org/) — GPL; review the license of the installed build |
| Chrony (`chronyc`) | NTP monitoring | [Chrony](https://chrony-project.org/) — GPLv2 |
| ethtool | NIC capability inspection | [ethtool](https://www.kernel.org/pub/software/network/ethtool/) |
| systemd | Service status and optional log access | [systemd](https://systemd.io/) |
| Node.js | Dashboard runtime | [Node.js](https://nodejs.org/) |
| PTPSync (v1.1.2) | Windows engine source base | [GridProtectionAlliance/PTPSync](https://github.com/GridProtectionAlliance/PTPSync/tree/v1.1.2) — MIT; see upstream `LICENSE` and `NOTICE.txt` |
| ptpd (embedded within PTPSync) | Native PTP implementation | [Upstream ptpd COPYRIGHT](https://github.com/GridProtectionAlliance/PTPSync/blob/v1.1.2/Source/Applications/ptpd/COPYRIGHT) — BSD-style notices |
| freegetopt (embedded within ptpd) | Command-line parsing | [Upstream freegetopt LICENSE](https://github.com/GridProtectionAlliance/PTPSync/blob/v1.1.2/Source/Applications/ptpd/src/dep/freegetopt/LICENSE) |

Install Linux system programs through your distribution's package manager. Their respective copyright and license notices and source availability apply independently; the MIT license of Velvet Open PTP does not change those obligations.

The Windows build fetches PTPSync v1.1.2 at commit `6b5b58dcaf363da5ac5a27731696905c38e4be6d` and applies `windows-client/client.patch`. This patch is a derivative of the upstream engine, not a relicensing of it. Original copyright notices are retained in the patched source, and the build's distribution archive includes the PTPSync license and notice, ptpd COPYRIGHT, and freegetopt LICENSE. Original Velvet tooling and contributions are MIT-licensed; embedded upstream code retains its respective terms. No upstream endorsement is implied.
