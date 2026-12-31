# Third-party software

Velvet Open PTP is a separate application. It runs standard system programs through their documented command-line interfaces and uses the LinuxPTP read-only Unix-domain management socket. No LinuxPTP or Chrony source code or binaries are included here.

| Software | Purpose | Upstream license/source |
| --- | --- | --- |
| LinuxPTP (`pmc`, `ptp4l`, `phc2sys`) | PTP engine and management | [LinuxPTP](https://linuxptp.nwtime.org/) — GPL; review the license of the installed build |
| Chrony (`chronyc`) | NTP monitoring | [Chrony](https://chrony-project.org/) — GPLv2 |
| ethtool | NIC capability inspection | [ethtool](https://www.kernel.org/pub/software/network/ethtool/) |
| systemd | Service status and optional log access | [systemd](https://systemd.io/) |
| Node.js | Dashboard runtime | [Node.js](https://nodejs.org/) |

Install these through your distribution's package manager. Their respective copyright and license notices and source availability apply independently; the MIT license of Velvet Open PTP does not change those obligations.
