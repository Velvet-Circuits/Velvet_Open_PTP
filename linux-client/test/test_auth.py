#!/usr/bin/env python3
import importlib.util
import pathlib
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('velvet_auth', pathlib.Path(__file__).resolve().parents[1]/'auth.py')
a=importlib.util.module_from_spec(spec)
spec.loader.exec_module(a)
GOOD='correct horse blue clock'
OTHER='new correct horse clock'

class AuthTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path=pathlib.Path(self.temp.name)/'admin-password.json'
        self.now=0
        self.auth=a.PasswordAuth(self.path,lambda:self.now)
        self.calls=[]
    def op(self,action,data):
        self.calls.append((action,data))
        return {'ok':True}
    def call(self,action,data=None,session=None):
        return self.auth.handle(session,action,{} if data is None else data,self.op)
    def setup_password(self):
        code,data=self.call('setup',{'password':GOOD,'confirmation':GOOD})
        self.assertEqual(code,200)
        return data['session']
    def test_setup_verifier_no_plaintext_and_protected_actions(self):
        self.assertEqual(self.call('info')[1],{'configured':False,'authenticated':False})
        self.assertEqual(self.call('service',{'action':'start'})[0],401)
        self.assertEqual(self.call('setup',{'password':GOOD,'confirmation':'different'})[0],400)
        with self.assertRaises(ValueError):
            self.call('setup',{'password':'short','confirmation':'short'})
        session=self.setup_password()
        self.assertNotIn(GOOD,self.path.read_text())
        record=a.load_record(self.path)
        self.assertEqual(record['algorithm'],'scrypt')
        self.assertEqual(len(record['salt']),64)
        self.assertTrue(a.verify(record,GOOD))
        self.assertFalse(a.verify(record,OTHER))
        self.assertEqual(self.call('setup',{'password':OTHER,'confirmation':OTHER})[0],409)
        self.assertEqual(self.call('service',{'action':'start'},session)[0],200)
        self.assertEqual(self.calls,[('service',{'action':'start'})])
        self.assertNotIn(session,self.path.read_text())
        self.assertEqual(self.call('logout',session=session)[0],200)
        self.assertEqual(self.call('status',session=session)[0],401)
    def test_login_new_session_and_expiry(self):
        first=self.setup_password()
        self.assertEqual(self.call('login',{'password':OTHER})[0],401)
        code,reply=self.call('login',{'password':GOOD},first)
        self.assertEqual(code,200)
        second=reply['session'];self.assertNotEqual(first,second)
        self.assertEqual(self.call('status',session=first)[0],401)
        self.now=a.SESSION_IDLE-1
        self.assertTrue(self.call('info',session=second)[1]['authenticated'])
        self.now+=a.SESSION_IDLE
        self.assertEqual(self.call('status',session=second)[0],401)
        self.assertFalse(self.call('info',session=second)[1]['authenticated'])
    def test_absolute_limit_and_restart(self):
        session=self.setup_password()
        self.assertFalse(a.PasswordAuth(self.path).handle(session,'info',{},self.op)[1]['authenticated'])
        for t in range(a.SESSION_IDLE//2,a.SESSION_MAX,a.SESSION_IDLE//2):
            self.now=t
            self.assertTrue(self.call('info',session=session)[1]['authenticated'])
        self.now=a.SESSION_MAX
        self.assertEqual(self.call('status',session=session)[0],401)
    def test_reset_invalidates_every_session(self):
        first=self.setup_password()
        second=self.call('login',{'password':GOOD})[1]['session']
        old=a.load_record(self.path)
        new=a.write_record(self.path,OTHER,replace=True)
        self.assertNotEqual(old['salt'],new['salt'])
        for session in (first,second):
            self.assertEqual(self.call('service',{'action':'stop'},session)[0],401)
        self.assertEqual(self.call('login',{'password':GOOD})[0],401)
        self.assertEqual(self.call('login',{'password':OTHER})[0],200)
        self.assertEqual(self.calls,[])
    def test_rate_limit_and_corrupt_file_fails_closed(self):
        self.setup_password()
        with patch.object(a,'verify',return_value=False):
            for _ in range(5):self.assertEqual(self.call('login',{'password':'wrong'})[0],401)
            self.assertEqual(self.call('login',{'password':'wrong'})[0],429)
            self.now=61
            self.assertEqual(self.call('login',{'password':'wrong'})[0],401)
        self.path.write_text('broken')
        with self.assertRaises(RuntimeError): self.call('setup',{'password':OTHER,'confirmation':OTHER})
        with self.assertRaises(RuntimeError): self.call('apply',{})
        self.assertEqual(self.calls,[])
    def test_atomic_first_setup_refuses_overwrite(self):
        first=a.write_record(self.path,GOOD)
        with self.assertRaises(FileExistsError):a.write_record(self.path,OTHER)
        self.assertEqual(a.load_record(self.path),first)

if __name__=='__main__':
    unittest.main()
