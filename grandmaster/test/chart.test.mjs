import test from 'node:test';
import assert from 'node:assert/strict';
import { rollingWindow, windowedPoints, axisScale, axisLabel } from '../public/chart-model.js';

const now = Date.parse('2026-12-31T17:00:00Z');
const row = (age, value) => ({ timestamp: new Date(now - age * 1000).toISOString(), value });

test('rolling windows exclude startup peaks only when they leave the selected duration', () => {
  const rows = [row(1000, 4e9), row(600, 80), row(10, 55), row(0, 100)];
  const ten = rollingWindow(rows, [], 10), twenty = rollingWindow(rows, [], 20);
  assert.deepEqual(ten, { start: now - 600000, end: now });
  assert.deepEqual(twenty, { start: now - 1200000, end: now });
  const recent = windowedPoints(rows, 'value', 15000, ten);
  assert.deepEqual(recent.map(p => p.value), [80,55,100]);
  assert.equal(axisScale(recent, 'ns').unit, 'ns');
  const longer = windowedPoints(rows, 'value', 15000, twenty);
  assert.equal(longer[0].value, 4e9);
  assert.equal(axisScale(longer, 'ns').unit, 's');
  assert.ok(axisScale(longer, 'ns').bound > 4e9);
});

test('both charts share the newest timestamp even with independent polling and PHC cadence', () => {
  assert.deepEqual(rollingWindow([row(4, 20)], [row(0, 30)]), { start: now - 600000, end: now });
  assert.deepEqual(rollingWindow([row(0, 20)], [row(4, 30)]), { start: now - 600000, end: now });
});

test('real gaps and missing NTP values do not become zeroes or interpolated readings', () => {
  const points = [row(40, 100), row(30, null), row(20, 200), row(10, 300), row(0, 0), row(10, 350)];
  const w = rollingWindow(points, [], 10);
  assert.deepEqual(windowedPoints(points, 'value', 15000, w, true).map(p=>[p.value,p.connect]), [[100,false],[200,false],[350,true],[0,true]]);
  assert.deepEqual(windowedPoints([row(50, 100), row(30, 200), row(20, 300)], 'value', 15000, w).map(p=>p.connect), [false,false,true]);
});

test('axis units and labels remain readable without clipping large real peaks', () => {
  for (const [peak, base, expected, factor] of [[450,'ns','ns',1],[4500,'ns','µs',1000],[1e7,'ns','ms',1e6],[8e9,'ns','s',1e9],[-1000,'µs','ms',1000],[1e6,'µs','s',1e6]]) {
    const scale = axisScale([{value:peak}],base);
    assert.equal(scale.unit,expected);
    assert.equal(scale.factor,factor);
    assert.ok(scale.bound>Math.abs(peak));
    assert.equal(axisLabel(0,factor),'0');
    assert.ok(axisLabel(scale.bound,factor).length<=12);
  }
  assert.equal(axisScale([], 'ns').unit,'ns');
});
