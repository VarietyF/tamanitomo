import test from 'node:test';
import assert from 'node:assert/strict';
import { Outbox } from '../src/outbox.mjs';
import { OffRecord } from '../src/off-record.mjs';
import { Store } from '../src/store.mjs';
import { Sensors } from '../src/sensors.mjs';

test('ambient sensors use opt-in weather and keep unavailable readings out of model context', async () => {
  let now = Date.parse('2026-03-19T13:00:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
    const q = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Friendly' }).id;
    let hits = 0;
    const sensors = new Sensors(store, { fetchImpl: async url => {
      hits++;
      assert.equal(url, 'https://wttr.in/S%C3%A3o%20Paulo?format=j1');
      return hits === 1 ? Response.json({ current_condition: [{ temp_C: '26', weatherDesc: [{ value: 'Sunny' }] }],
        nearest_area: [{ latitude: '-23.5' }], weather: [{ astronomy: [{ sunrise: '06:21 AM', sunset: '06:28 PM' }] }] }) :
        new Response('Unavailable', { status: 503 });
    } });
    const run = () => sensors.run({ profile: p, occurrence: now, zone: 'America/Sao_Paulo' });
    await run();
    assert.equal(hits, 0);
    assert.equal(sensors.current(p).find(row => row.name === 'daylight').data.season, null);
    sensors.configure(p, { weather: true, location: 'São Paulo', daylight: true, contact: true });
    await run();
    assert.equal(sensors.current(p).find(row => row.name === 'daylight').data.season, 'autumn');
    const before = sensors.current(p).find(row => row.name === 'weather');
    assert.equal(before.data.temperatureC, 26);
    now += 900000;
    await run();
    const after = sensors.current(p).find(row => row.name === 'weather');
    assert.equal(after.state, 'unavailable');
    assert.equal(after.observed, before.observed);
    assert.ok(!sensors.context(p, now).some(row => row.sensor === 'weather'));
    assert.deepEqual(sensors.current(q), []);
  } finally { store.close(); }
});

test('fresh reported sleep holds outreach and a near-morning wake can lift the quiet gate', async () => {
  let now = Date.parse('2026-03-19T13:00:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' }).id;
    const q = store.addProfile({ name: 'Oak', owner: 'Lee', persona: 'Reader' }).id;
    const offRecord = new OffRecord(store, async () => 'Private response.');
    const sensors = new Sensors(store, { offRecord });
    const sent = [];
    const outbox = new Outbox(store, { sleepState: (id, when) => sensors.sleepState(id, when),
      transports: new Map([['sample', row => { sent.push(row); return 'sent'; }]]) });
    outbox.configure(p, { enabled: true, zone: 'UTC', cap: 5, quietStart: '23:00', quietEnd: '08:00' });
    assert.throws(() => sensors.reportSleep(p, { asleep: true, since: now }), /Enable/);
    sensors.configure(p, { contact: true, weather: false, daylight: false, sleep: true });
    const first = sensors.reportSleep(p, { asleep: true, since: now - 60_000, source: 'device' });
    assert.equal(first.asleep, true);
    assert.throws(() => sensors.reportSleep(p, { asleep: false, since: now }), /already exists/);
    assert.equal(sensors.sleepState(q, now), null);
    outbox.queue(p, { key: 'daytime', target: 'sample', body: 'Hello.' });
    assert.equal((await outbox.dispatch(p)).state, 'skipped');
    now += 31 * 60000;
    assert.equal(sensors.current(p).find(row => row.name === 'sleep').state, 'unavailable');
    assert.equal((await outbox.dispatch(p)).state, 'completed');
    now = Date.parse('2026-03-20T07:15:00Z');
    outbox.queue(p, { key: 'morning', target: 'sample', body: 'Good morning.' });
    assert.equal((await outbox.dispatch(p)).state, 'skipped');
    sensors.reportSleep(p, { asleep: false, since: now - 11 * 60000, source: 'device' });
    assert.equal((await outbox.dispatch(p)).state, 'completed');
    assert.equal(sent.length, 2);
    const stretch = offRecord.start(p);
    await offRecord.turn(p, stretch.id, { text: 'Do not persist these private words.' });
    const awareness = sensors.context(p, now).find(row => row.sensor === 'private_contact');
    assert.deepEqual(awareness.data, { status: 'active' });
    assert.doesNotMatch(JSON.stringify(sensors.context(p, now)), /Do not persist/);
    offRecord.end(p, stretch.id);
    assert.equal(sensors.context(p, now).find(row => row.sensor === 'private_contact').data.status, 'recent');
    now += 24 * 3600000;
    assert.ok(!sensors.context(p, now).some(row => row.sensor === 'private_contact'));
  } finally { store.close(); }
});
