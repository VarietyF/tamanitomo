import { localClock } from './outbox.mjs';

const dayMs = 86400000;
const dayMinutes = 1440;
const nightsRequired = 5;
const edgeMinutes = 90;
const moveMinutes = 30;
const quietMinimum = 360;
const wrap = minutes => (minutes + dayMinutes) % dayMinutes;
const hhmm = minutes => [Math.floor(minutes / 60), minutes % 60].map(n => String(n).padStart(2, '0')).join(':');

function previousDate(day) {
  return new Date(Date.parse(day) - dayMs).toISOString().slice(0, 10);
}

export class AdaptiveQuietHours {
  constructor(store, outbox) {
    this.store = store;
    this.outbox = outbox;
    store.db.exec(`CREATE TABLE IF NOT EXISTS quiet_history (
      profile TEXT NOT NULL REFERENCES profiles(id), occurrence INTEGER NOT NULL, zone TEXT NOT NULL,
      old_start INTEGER NOT NULL, old_end INTEGER NOT NULL, new_start INTEGER NOT NULL, new_end INTEGER NOT NULL,
      late_nights INTEGER NOT NULL, early_mornings INTEGER NOT NULL, PRIMARY KEY(profile,occurrence)
    ) STRICT;`);
  }
  history(profile) {
    this.store.profile(profile);
    return this.store.all(`SELECT occurrence,zone,old_start,old_end,new_start,new_end,late_nights,early_mornings
      FROM quiet_history WHERE profile=? ORDER BY occurrence DESC LIMIT 50`, profile);
  }
  run({ profile, occurrence }) {
    return this.store.transaction(() => {
      const policy = this.outbox.policy(profile);
      if (!policy.adaptive || policy.quiet_start === policy.quiet_end) {
        return { state: 'skipped', detail: 'Adaptive quiet hours are off or there is no quiet window.' };
      }
      if (this.store.one('SELECT 1 FROM quiet_history WHERE profile=? AND occurrence=?', profile, occurrence)) {
        return { state: 'skipped', detail: 'This adjustment was already recorded.' };
      }
      const messages = this.store.all(`SELECT m.created FROM messages m JOIN conversations c ON m.conversation=c.id
         WHERE c.profile=? AND m.speaker='owner' AND m.created>=? AND m.created<=?`,
      profile, occurrence - 14 * dayMs, occurrence);
      const late = new Set(), early = new Set();
      for (const { created } of messages) {
        const { day, minute } = localClock(created, policy.zone);
        const night = minute >= 720 ? day : previousDate(day);
        const afterStart = wrap(minute - policy.quiet_start);
        const beforeEnd = wrap(policy.quiet_end - minute);
        if (afterStart > 0 && afterStart <= edgeMinutes) late.add(night);
        if (beforeEnd > 0 && beforeEnd <= edgeMinutes) early.add(night);
      }
      const start = wrap(policy.quiet_start + (late.size >= nightsRequired ? moveMinutes : 0));
      const end = wrap(policy.quiet_end - (early.size >= nightsRequired ? moveMinutes : 0));
      if (start === policy.quiet_start && end === policy.quiet_end) {
        return { state: 'skipped', detail: 'No consistent contact near the quiet-hours edges.' };
      }
      if (wrap(end - start) < quietMinimum) {
        return { state: 'skipped', detail: 'An adjustment would leave less than six hours of quiet.' };
      }
      this.store.run('UPDATE outreach_policy SET quiet_start=?,quiet_end=? WHERE profile=?', start, end, profile);
      this.outbox.policyChanged(profile);
      this.store.run('INSERT INTO quiet_history VALUES (?,?,?,?,?,?,?,?,?)', profile, occurrence, policy.zone,
        policy.quiet_start, policy.quiet_end, start, end, late.size, early.size);
      return { state: 'completed', detail: `Adjusted quiet hours to ${hhmm(start)}–${hhmm(end)} from recent owner activity.` };
    });
  }
}
