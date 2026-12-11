import { Rejected, text } from './store.mjs';
import { localClock } from './outbox.mjs';

const hour = 3600000;
const dayMs = 24 * hour;
const sleepFreshness = 30 * 60000;
const moonCycle = 29.530588853;
const newMoon = Date.parse('2000-01-06T18:14:00Z');
const phases = ['new', 'waxing crescent', 'first quarter', 'waxing gibbous', 'full', 'waning gibbous', 'last quarter', 'waning crescent'];
const seasons = ['winter', 'spring', 'summer', 'autumn'];

export class Sensors {
  constructor(store, { fetchImpl = fetch, offRecord } = {}) {
    this.store = store;
    this.fetch = fetchImpl;
    this.offRecord = offRecord;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS sensor_policy (
        profile TEXT PRIMARY KEY REFERENCES profiles(id), weather INTEGER NOT NULL,
        location TEXT, latitude REAL, daylight INTEGER NOT NULL, contact INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS sensor_readings (
        profile TEXT NOT NULL REFERENCES profiles(id), name TEXT NOT NULL, checked INTEGER NOT NULL,
        observed INTEGER, state TEXT NOT NULL CHECK(state IN ('ok','unavailable')), data TEXT,
        PRIMARY KEY(profile,name)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS owner_sleep (
        profile TEXT PRIMARY KEY REFERENCES profiles(id), checked INTEGER NOT NULL, asleep INTEGER NOT NULL,
        since INTEGER NOT NULL, slept_minutes INTEGER, source TEXT NOT NULL
      ) STRICT;
    `);
    if (!store.all('PRAGMA table_info(sensor_policy)').some(row => row.name === 'sleep')) {
      store.db.exec('ALTER TABLE sensor_policy ADD COLUMN sleep INTEGER NOT NULL DEFAULT 0');
    }
  }
  policy(profile) {
    this.store.profile(profile);
    return this.store.one('SELECT * FROM sensor_policy WHERE profile=?', profile) ??
      { weather: 0, location: null, latitude: null, daylight: 1, contact: 1, sleep: 0 };
  }
  configure(profile, input) {
    this.store.profile(profile);
    const { weather, daylight, contact, latitude = null } = input;
    if ([weather, daylight, contact].some(value => typeof value !== 'boolean') ||
        (latitude !== null && (!Number.isFinite(latitude) || latitude < -90 || latitude > 90))) {
      throw new Rejected(400, 'Invalid sensor settings.');
    }
    if (input.sleep !== undefined && typeof input.sleep !== 'boolean') throw new Rejected(400, 'Invalid sleep sensor setting.');
    const location = weather ? text(input.location, 'Weather location', 100) : null;
    this.store.transaction(() => {
      const old = this.policy(profile);
      this.store.run(`INSERT INTO sensor_policy VALUES (?,?,?,?,?,?,?) ON CONFLICT(profile)
        DO UPDATE SET weather=excluded.weather,location=excluded.location,latitude=excluded.latitude,
        daylight=excluded.daylight,contact=excluded.contact,sleep=excluded.sleep`, profile, Number(weather), location, latitude, Number(daylight), Number(contact), Number(input.sleep ?? old.sleep));
      if (!weather || old.location !== location) this.store.run("DELETE FROM sensor_readings WHERE profile=? AND name='weather'", profile);
      if (!daylight || old.latitude !== latitude) this.store.run("DELETE FROM sensor_readings WHERE profile=? AND name='daylight'", profile);
      if (!contact) this.store.run("DELETE FROM sensor_readings WHERE profile=? AND name='contact'", profile);
      if (!(input.sleep ?? old.sleep)) this.store.run('DELETE FROM owner_sleep WHERE profile=?', profile);
    });
    return this.policy(profile);
  }
  current(profile) {
    this.store.profile(profile);
    const rows = this.store.all(`SELECT name,checked,observed,state,data FROM sensor_readings
      WHERE profile=? ORDER BY name`, profile).map(row => ({ ...row, data: row.data === null ? null : JSON.parse(row.data) }));
    const saved = this.store.one('SELECT checked FROM owner_sleep WHERE profile=?', profile);
    const sleep = saved ? this.sleepState(profile, this.store.clock()) : null;
    if (saved) rows.push({ name: 'sleep', checked: saved.checked, observed: sleep?.checked ?? null,
      state: sleep ? 'ok' : 'unavailable', data: sleep });
    return rows;
  }
  context(profile, now) {
    const entries = this.current(profile).filter(row => row.state === 'ok' && row.observed <= now &&
      row.observed >= now - (row.name === 'sleep' ? sleepFreshness : 2 * hour))
      .map(row => ({ sensor: row.name, observed: row.observed, data: row.data }));
    const awareness = this.policy(profile).contact ? this.offRecord?.awareness?.(profile, now) : null;
    if (awareness) entries.push({ sensor: 'private_contact', observed: awareness.lastAt, data: { status: awareness.status } });
    return entries;
  }
  sleepState(profile, now) {
    if (!this.policy(profile).sleep) return null;
    const row = this.store.one('SELECT checked,asleep,since,slept_minutes,source FROM owner_sleep WHERE profile=? AND checked BETWEEN ? AND ?',
      profile, now - sleepFreshness, now);
    return row ? { checked: row.checked, asleep: Boolean(row.asleep), since: row.since,
      sleptMinutes: row.slept_minutes, source: row.source } : null;
  }
  reportSleep(profile, input) {
    if (!this.policy(profile).sleep) throw new Rejected(409, 'Enable the sleep sensor before recording a report.');
    const now = this.store.clock();
    const { checkedAt = now, asleep, since, sleptMinutes = null, source = 'owner' } = input;
    if (typeof asleep !== 'boolean' || !Number.isSafeInteger(checkedAt) || !Number.isSafeInteger(since) ||
        since > checkedAt || checkedAt > now || checkedAt < now - sleepFreshness || since < checkedAt - 48 * hour ||
        (sleptMinutes !== null && (!Number.isInteger(sleptMinutes) || sleptMinutes < 0 || sleptMinutes > 1440)) ||
        !['owner', 'device', 'integration'].includes(source)) throw new Rejected(400, 'Use a recent sleep report with valid times.');
    return this.store.transaction(() => {
      const current = this.store.one('SELECT * FROM owner_sleep WHERE profile=?', profile);
      if (current && (current.checked > checkedAt || (current.checked === checkedAt &&
          (current.asleep !== Number(asleep) || current.since !== since || current.slept_minutes !== sleptMinutes || current.source !== source)))) {
        throw new Rejected(409, 'A recent sleep report already exists.');
      }
      this.store.run(`INSERT INTO owner_sleep VALUES (?,?,?,?,?,?) ON CONFLICT(profile)
        DO UPDATE SET checked=excluded.checked,asleep=excluded.asleep,since=excluded.since,
        slept_minutes=excluded.slept_minutes,source=excluded.source`, profile, checkedAt, Number(asleep), since, sleptMinutes, source);
      return this.sleepState(profile, now);
    });
  }
  async run({ profile, occurrence, zone }) {
    const policy = this.policy(profile);
    const now = this.store.clock();
    // Missed old observations cannot be re-created from current external conditions.
    const checked = Math.max(occurrence, now);
    const readings = [];
    let weather = null;
    if (policy.weather) {
      try { weather = await this.weather(policy.location); } catch { /* Retain the last usable reading for diagnostics. */ }
      readings.push(['weather', weather]);
    }
    if (policy.daylight) readings.push(['daylight', daylight(checked, zone, policy.latitude ?? weather?.latitude ?? null, weather)]);
    if (policy.contact) readings.push(['contact', this.contact(profile, checked, zone)]);
    return this.store.transaction(() => {
      if (JSON.stringify(this.policy(profile)) !== JSON.stringify(policy)) {
        return { state: 'skipped', detail: 'Sensor settings changed during the poll.' };
      }
      for (const [name, data] of readings) this.record(profile, name, checked, data);
      const failures = readings.filter(([, data]) => data === null).length;
      return readings.length === 0 ? { state: 'skipped', detail: 'No enabled sensors.' } :
        { state: failures === readings.length ? 'failed' : 'completed',
          detail: `Recorded ${readings.length - failures} sensor reading(s). ${failures} unavailable.` };
    });
  }
  record(profile, name, at, data) {
    const valid = data !== null;
    this.store.run(`INSERT INTO sensor_readings VALUES (?,?,?,?,?,?) ON CONFLICT(profile,name) DO UPDATE SET
      checked=excluded.checked, state=excluded.state, observed=coalesce(excluded.observed,sensor_readings.observed),
      data=coalesce(excluded.data,sensor_readings.data) WHERE excluded.checked>=sensor_readings.checked`,
    profile, name, at, valid ? at : null, valid ? 'ok' : 'unavailable', valid ? JSON.stringify(data) : null);
  }
  contact(profile, now, zone) {
    const row = this.store.one(`SELECT min(m.created) AS first,max(m.created) AS last
      FROM messages m JOIN conversations c ON m.conversation=c.id
      WHERE c.profile=? AND m.speaker='owner' AND m.created<=?`, profile, now);
    const last = Math.max(row.last ?? -Infinity, this.offRecord?.lastOwner(profile, now) ?? -Infinity);
    return { lastAt: Number.isFinite(last) ? last : null,
      knownDays: row.first === null ? null : Math.floor((Date.parse(localClock(now, zone).day) -
        Date.parse(localClock(row.first, zone).day)) / dayMs) };
  }
  async weather(location) {
    const response = await this.fetch('https://wttr.in/' + encodeURIComponent(location) + '?format=j1', {
      redirect: 'error', signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'tamanitomo' },
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error('Weather unavailable.');
    }
    let bytes = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > 512 * 1024) throw new Error('Weather response is too large.');
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString());
    const current = data.current_condition?.[0];
    const astronomy = data.weather?.[0]?.astronomy?.[0];
    const tempC = Number(current?.temp_C);
    if (!current || !Number.isFinite(tempC) || tempC < -120 || tempC > 80) throw new Error('Invalid weather response.');
    const latitude = Number(data.nearest_area?.[0]?.latitude);
    return {
      location, temperatureC: tempC, description: text(current.weatherDesc?.[0]?.value, 'Weather description', 120),
      latitude: Number.isFinite(latitude) && Math.abs(latitude) <= 90 ? latitude : null,
      sunrise: safeSunTime(astronomy?.sunrise), sunset: safeSunTime(astronomy?.sunset),
    };
  }
}

function safeSunTime(value) {
  return typeof value === 'string' && /^\d{2}:\d{2} [AP]M$/.test(value) ? value : null;
}

function daylight(at, zone, latitude, weather) {
  const { day } = localClock(at, zone);
  const month = Number(day.slice(5, 7));
  const north = Math.floor((month % 12) / 3);
  const season = latitude === null || Math.abs(latitude) < 15 ? null : seasons[(north + (latitude < 0 ? 2 : 0)) % 4];
  const elapsed = (at - newMoon) / dayMs;
  const fraction = ((elapsed % moonCycle + moonCycle) % moonCycle) / moonCycle;
  return { day, zone, season, moon: phases[Math.round(fraction * 8) % 8],
    sunrise: weather?.sunrise ?? null, sunset: weather?.sunset ?? null };
}
