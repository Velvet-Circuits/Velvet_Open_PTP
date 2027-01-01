#!/usr/bin/env python3
import importlib.util
import pathlib
import tempfile
import unittest
import json
import datetime
from unittest.mock import patch, call
from types import SimpleNamespace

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
    def test_native_telemetry_and_events_persist(self):
        ptp=m.parse_sample('ptp','ptp4l[12.345]: master offset -195312 s2 freq +59773 path delay 1924')
        system=m.parse_sample('system','phc2sys[12.456]: CLOCK_REALTIME phc offset 272670 s2 freq +107679 delay 2798')
        self.assertEqual((ptp['offsetNs'],ptp['delayNs'],ptp['monotonicSec']),(-195312,1924,12.345))
        self.assertTrue(system['outsideTarget'])
        self.assertEqual(system['servoState'],2)
        self.assertIsNone(m.parse_sample('system','waiting for ptp4l'))
        with tempfile.TemporaryDirectory() as d:
            path=pathlib.Path(d)
            old=path/((datetime.datetime.now(datetime.timezone.utc).date()-datetime.timedelta(days=9)).isoformat()+'T00.jsonl')
            old.write_text('old')
            untouched=path/'not-telemetry.jsonl';untouched.write_text('keep')
            writer=m.Telemetry(P,path)
            writer.event('grandmaster_acquired',{'to':'a'})
            writer.sample(ptp);writer.sample(system);writer.close()
            self.assertIsNone(writer.error)
            self.assertFalse(old.exists());self.assertTrue(untouched.exists())
            records=[json.loads(line) for f in path.glob('????-??-??T??.jsonl') for line in f.read_text().splitlines()]
            self.assertEqual([x['kind'] for x in records],['event','sample','sample'])
            self.assertEqual(records[1]['domain'],10)
            self.assertEqual(records[1]['session'],records[2]['session'])
            # A second service session appends instead of truncating the archive.
            second=m.Telemetry(P,path);second.sample(system);second.close()
            records=[json.loads(line) for f in path.glob('????-??-??T??.jsonl') for line in f.read_text().splitlines()]
            self.assertEqual(len(records),4);self.assertNotEqual(records[2]['session'],records[3]['session'])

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
                self.assertEqual(m.read_profile(),{**P,**m.POLICY_DEFAULTS})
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

    def test_policy_migration_and_validation(self):
        legacy=m.validate(P)
        self.assertEqual(legacy['clockPolicy'],'ptp-only')
        auto={**legacy,'clockPolicy':'ptp-preferred','ntpPrimary':'192.168.24.20','ntpSecondary':'ntp.example.net'}
        self.assertEqual(m.validate(auto),auto)
        self.assertEqual(m.validate({**auto,'clockPolicy':'ntp-only','interface':''})['interface'],'')
        for bad in ({**auto,'ntpPrimary':'host\nmakestep 1 -1'}, {**auto,'ntpPrimary':'-x'},
                    {**auto,'ntpPrimary':'127.0.0.1'}, {**auto,'ntpPrimary':''}, {**auto,'syncSystemClock':False},
                    {**auto,'timestamping':'software'}, {**auto,'ptpLossSeconds':True}, {**auto,'ptpRecoverySeconds':5},
                    {**auto,'ntpSecondary':'192.168.24.20'}, {**P,'clockPolicy':'ptp-only'}):
            with self.assertRaises(ValueError): m.validate(bad)
        args=m.chrony_args(auto,'_chrony',pathlib.Path('/run/velvet-ptp-client/chrony'))
        self.assertIn('port 0',args);self.assertIn('cmdport 0',args);self.assertIn('-R',args)
        self.assertIn('leapsecmode slew',args);self.assertIn('server 192.168.24.20 iburst minpoll 4 maxpoll 6',args)
        self.assertFalse(any('makestep' in x or 'initstepslew' in x or x in ('-q','-s') for x in args))
        with patch.object(m,'ntp_identity',side_effect=ValueError('not installed')),patch.object(m,'check_nic'):
            with self.assertRaisesRegex(ValueError,'not installed'):m.check_start(auto)

    def test_hysteresis_and_recovery(self):
        s=m.SourceSelector('ptp-preferred',30,60,0)
        self.assertIsNone(s.target('gm',0));self.assertIsNone(s.target('gm',2));self.assertEqual(s.target('gm',4),'ptp');s.activated('ptp')
        self.assertIsNone(s.target(None,6));self.assertIsNone(s.target(None,35));self.assertEqual(s.target(None,36),'ntp')
        self.assertEqual(s.target('gm',40),'ntp');self.assertEqual(s.target('gm',60),'ntp')
        self.assertEqual(s.target(None,70),'ntp');self.assertEqual(s.target('gm',80),'ntp')
        self.assertEqual(s.target('gm',139),'ntp');self.assertEqual(s.target('gm',140),'ptp')
        s.activated('ptp');self.assertIsNone(s.target('other-gm',141))
        self.assertEqual(m.SourceSelector('ntp-only',30,60,0).target('gm',0),'ntp')

    def test_flapping_grandmaster_does_not_prevent_ntp(self):
        s=m.SourceSelector('ptp-preferred',30,60,0)
        for t in range(0,30,2):
            self.assertIsNone(s.target('gm' if t%4==0 else None,t))
        self.assertEqual(s.target('gm',30),'ntp')

    def test_handover_stops_before_new_writer_and_guard(self):
        calls=[];processes=[]
        class Fake:
            def __init__(self):self.returncode=None
            def poll(self):return self.returncode
        def start(source):
            self.assertTrue(all(x.poll() is not None for x in processes));calls.append('start '+source)
            proc=Fake();processes.append(proc);return proc
        def stop(proc):calls.append('stop');proc.returncode=0
        o=m.ClockOwner(stop,lambda:calls.append('guard'),start,lambda *x:None)
        o.switch('ptp');o.switch('ntp');o.switch('ptp');o.switch(None)
        self.assertEqual(calls,['guard','start ptp','stop','guard','start ntp','stop','guard','start ptp','stop'])
        o.switch('ptp');o.stop_process=lambda x:None
        with self.assertRaisesRegex(RuntimeError,'did not terminate'):o.switch('ntp')
        self.assertEqual(o.source,'ptp');self.assertEqual(calls.count('start ntp'),1)

    def test_conflict_after_handover_does_not_start_new_writer(self):
        class Fake:
            returncode=None
            def poll(self):return self.returncode
        def stop(proc):proc.returncode=0
        o=m.ClockOwner(stop,lambda:None,lambda _:Fake(),lambda *args:None)
        o.switch('ptp')
        def blocked():raise RuntimeError('external clock')
        o.guard=blocked
        with self.assertRaisesRegex(RuntimeError,'external clock'):o.switch('ntp')
        self.assertIsNone(o.process);self.assertIsNone(o.source)

    def test_chronyc_private_socket_compatible_arguments(self):
        account=SimpleNamespace(pw_uid=123,pw_gid=124)
        tracking='Reference ID : A29FC801 (162.159.200.1)\nStratum : 4\nSystem time : 0.000123456 seconds slow of NTP time\nLast offset : -0.000001 seconds\nRoot delay : 0.001 seconds\nRoot dispersion : 0.0001 seconds\nLeap status : Normal\n'
        sources='^* 162.159.200.1 3 6 377 12 -23us\n'
        with patch.object(m.subprocess,'run',side_effect=[
                SimpleNamespace(returncode=0,stdout=tracking,stderr=''),
                SimpleNamespace(returncode=0,stdout=sources,stderr='')]) as run:
            v=m.query_ntp(account)
        self.assertTrue(v['synchronized'])
        self.assertEqual(v['server'],'162.159.200.1')
        socket_path=str(m.RUN/'chrony'/'chronyd.sock')
        expected=dict(text=True,capture_output=True,timeout=3,
                      env={**m.os.environ,'LC_ALL':'C'},user=123,group=124,extra_groups=[])
        self.assertEqual(run.call_args_list,[
            call(['/usr/bin/chronyc','-n','-h',socket_path,'tracking'],**expected),
            call(['/usr/bin/chronyc','-n','-h',socket_path,'sources'],**expected)])

    def test_managed_unit_can_signal_privilege_dropped_writer(self):
        unit=pathlib.Path(__file__).resolve().parents[1]/'deploy'/'velvet-ptp-client.service'
        capabilities=next(line.split('=',1)[1].split() for line in unit.read_text().splitlines()
                          if line.startswith('CapabilityBoundingSet='))
        self.assertIn('CAP_KILL',capabilities)
        self.assertNotIn('CAP_SYS_ADMIN',capabilities)

    def test_failed_signal_keeps_handover_blocked(self):
        class Fake:
            returncode=None
            def poll(self):return self.returncode
            def terminate(self):raise PermissionError('Operation not permitted')
        starts=[]
        def start(source):starts.append(source);return Fake()
        owner=m.ClockOwner(m.terminate,lambda:None,start,lambda *args:None)
        owner.switch('ntp')
        with self.assertRaisesRegex(RuntimeError,'could not be stopped'):
            owner.switch('ptp')
        self.assertEqual(starts,['ntp'])
        self.assertEqual(owner.source,'ntp')
        self.assertIsNotNone(owner.process)

    def test_ntp_tracking_requires_fresh_selected_source(self):
        tracking='Reference ID : C0A81814 (192.168.24.20)\nStratum : 3\nSystem time : 0.000123456 seconds slow of NTP time\nLast offset : -0.000001 seconds\nRoot delay : 0.001 seconds\nRoot dispersion : 0.0001 seconds\nLeap status : Normal\n'
        sources='^* 192.168.24.20 2 6 377 12 -23us\n'
        v=m.parse_ntp_tracking(tracking,sources)
        self.assertTrue(v['synchronized']);self.assertEqual(v['offsetNs'],-123456);self.assertEqual(v['rootDelayNs'],1000000)
        for bad in (sources.replace('^*','^?'),sources.replace('377','000'),sources.replace(' 12 ',' 5m '),''):
            self.assertFalse(m.parse_ntp_tracking(tracking,bad)['synchronized'])
        self.assertFalse(m.parse_ntp_tracking(tracking.replace('Normal','Not synchronised'),sources)['synchronized'])
        self.assertFalse(m.parse_ntp_tracking(tracking,sources.replace('192.168.24.20','192.168.24.21'))['synchronized'])

if __name__ == "__main__":
    unittest.main()
