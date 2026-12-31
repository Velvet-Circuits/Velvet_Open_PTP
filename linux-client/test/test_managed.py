#!/usr/bin/env python3
import importlib.util
import pathlib
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("managed", pathlib.Path(__file__).resolve().parents[1] / "managed.py")
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
P = dict(interface="enp4s0", domain=10, timestamping="hardware", transport="UDPv4", delay="E2E", announce=1, sync=0, delayReq=0, syncSystemClock=True, expectedUtcOffset=37)
PMC = """a-1 seq 0 RESPONSE MANAGEMENT PORT_DATA_SET
 portState SLAVE
a-0 seq 1 RESPONSE MANAGEMENT TIME_STATUS_NP
 gmPresent true
 gmIdentity b
a-0 seq 4 RESPONSE MANAGEMENT DEFAULT_DATA_SET
 domainNumber 10
 clockIdentity a
a-0 seq 5 RESPONSE MANAGEMENT TIME_PROPERTIES_DATA_SET
 currentUtcOffset 37
 currentUtcOffsetValid 1
 ptpTimescale 1
 leap61 0
 leap59 0"""

class ManagedTests(unittest.TestCase):
    def test_new_and_legacy_timestamp_caps(self):
        output = "Capabilities:\n hardware-transmit\n software-transmit\n hardware-receive\n software-receive\n hardware-raw-clock\nHardware timestamp provider index: 0\nHardware timestamp provider qualifier: Precise (IEEE 1588 quality)\nHardware timestamp source: MAC"
        self.assertEqual(m.parse_timestamp_caps(output), {"hardware":True,"software":True,"phc":0})
        self.assertIsNone(m.parse_timestamp_caps(output.replace("Precise","Approx"))["phc"])
        self.assertEqual(m.parse_timestamp_caps(output.split("Hardware timestamp provider")[0]+"PTP Hardware Clock: 1")["phc"],1)
        self.assertEqual(m.parse_timestamp_caps("Capabilities:\n software-receive\n software-system-clock\nPTP Hardware Clock: none"), {"hardware":False,"software":False,"phc":None})
    def test_strict_profile(self):
        self.assertIn("clientOnly 1", m.render(P))
        self.assertIn("free_running 1", m.render({**P, "timestamping":"software"},True))
        self.assertIn("first_step_threshold 0", m.render({**P, "timestamping":"software"}))
        for bad in (dict(P, interface="x\nserverOnly 1"), dict(P, domain=True), dict(P, expectedUtcOffset=-1), dict(P, syncSystemClock="yes"), dict(P, arbitrary=True)):
            with self.assertRaises(ValueError): m.validate(bad)
    def test_gm_checks(self):
        self.assertEqual(m.gm_ready(PMC,P),"b")
        for bad in (PMC.replace("37","36"),PMC.replace("leap61 0","leap61 1"),PMC.replace("domainNumber 10","domainNumber 11"),PMC.replace("gmIdentity b","gmIdentity a"),PMC.replace("SLAVE","MASTER")):
            self.assertIsNone(m.gm_ready(bad,P))
        self.assertEqual(m.gm_ready(PMC.replace("SLAVE","UNCALIBRATED"),P,True),"b")
        self.assertIsNone(m.gm_ready(PMC.replace("SLAVE","UNCALIBRATED"),P))
    def test_apply_requires_stopped(self):
        with patch.object(m,"unit_property",return_value="active"):
            with self.assertRaises(ValueError): m.action("apply",P)
        with tempfile.TemporaryDirectory() as d:
            with patch.object(m,"PROFILE",pathlib.Path(d)/"profile.json"),patch.object(m,"unit_property",return_value="inactive"),patch.object(m,"check_nic"),patch.object(m,"state",return_value={"ok":True}):
                self.assertEqual(m.action("apply",P),{"ok":True})
                self.assertEqual(m.read_profile(),P)
    def test_commands_allowlist_and_boot_gate(self):
        with patch.object(m,"command") as command,patch.object(m,"read_profile",return_value=P),patch.object(m,"unit_property",return_value="inactive"):
            for verb in ("daemon-reload","start other.service","enable"):
                with self.assertRaises(ValueError): m.action("service",{"action":verb})
            command.assert_not_called()
        with patch.object(m,"read_profile",return_value=P),patch.object(m,"unit_property",return_value="active"),patch.object(m,"boot_conflicts",return_value=[]),patch.object(m,"state",return_value={}),patch.object(m,"command") as command:
            m.action("service",{"action":"enable"})
            command.assert_called_once_with(["/usr/bin/systemctl","enable",m.UNIT],timeout=35)
    def test_conflict_preflight(self):
        with patch.object(m,"check_nic"),patch.object(m,"conflicts",return_value=["chrony.service"]):
            with self.assertRaisesRegex(ValueError,"chrony"): m.check_start(P)

if __name__ == "__main__":
    unittest.main()
