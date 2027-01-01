import test from 'node:test';
import assert from 'node:assert/strict';
import { grandmasterState, serviceControls } from '../public/service-model.js';

const unit='velvet-ptp-grandmaster.service';
const snapshot=active=>({services:[{id:'chrony.service',load:'loaded',active:'active'},{id:unit,load:'loaded',active}],ptp:{available:true,state:'MASTER'}});

test('Grandmaster service state is read from the exact configured systemd unit, not MASTER or Chrony',()=>{
  for(const [active,expected] of [['active','running'],['inactive','stopped'],['failed','failed'],['activating','starting'],['deactivating','stopping'],['reloading','starting']])assert.equal(grandmasterState(snapshot(active),unit),expected);
  assert.equal(grandmasterState(snapshot('active'),unit,true),'unknown');
  assert.equal(grandmasterState(snapshot('active'),'another.service'),'unknown');
  assert.equal(grandmasterState({services:[{id:unit,load:'not-found',active:'inactive'}]},unit),'unknown');
});

test('service controls respect authorization, pending operations and current state',()=>{
  for(const state of ['running','stopped','failed','starting','stopping','unknown']){
    assert.deepEqual(serviceControls(state,false,false),{start:false,stop:false,restart:false});
    assert.deepEqual(serviceControls(state,true,true),{start:false,stop:false,restart:false});
  }
  assert.deepEqual(serviceControls('running',true,false),{start:false,stop:true,restart:true});
  assert.deepEqual(serviceControls('stopped',true,false),{start:true,stop:false,restart:false});
  assert.deepEqual(serviceControls('failed',true,false),{start:true,stop:false,restart:false});
  for(const state of ['starting','stopping'])assert.deepEqual(serviceControls(state,true,false),{start:false,stop:false,restart:false});
});
