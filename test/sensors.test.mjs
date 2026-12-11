import test from 'node:test';
import assert from 'node:assert/strict';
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
