import test from 'node:test';
import assert from 'node:assert/strict';
import {makeVerifier,AdminAuth,checkVerifier} from '../admin-auth.mjs';
test('password verifier, rate limit, session expiration and revocation',async()=>{
 const password='sample-test-password';const v=await makeVerifier(password);assert.notEqual(v.hash,password);assert.throws(()=>checkVerifier({version:1}));await assert.rejects(makeVerifier('short'));
 let now=0;const a=new AdminAuth(v,{now:()=>now});await assert.rejects(a.login('incorrect-password'),/Incorrect/);await assert.rejects(a.login(password),/wait/);now+=2000;
 let token=await a.login(password);assert.equal(a.authorized('Bearer '+token),true);assert.equal(a.authorized('Bearer '+password),false);a.logout('Bearer '+token);assert.equal(a.authorized('Bearer '+token),false);
 token=await a.login(password);now+=8*3600000;assert.equal(a.authorized('Bearer '+token),false);
});
