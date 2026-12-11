import { Rejected } from './store.mjs';

export class ModelPreferences {
  constructor(store, plans) {
    this.store = store;
    this.plans = plans;
    store.db.exec(`CREATE TABLE IF NOT EXISTS model_preferences (
      profile TEXT PRIMARY KEY REFERENCES profiles(id), chat TEXT NOT NULL, background TEXT NOT NULL
    ) STRICT`);
  }
  selected(profile) {
    const row = this.store.one('SELECT chat,background FROM model_preferences WHERE profile=?', profile);
    return {
      chat: row?.chat ?? 'default',
      background: row?.background ?? 'default',
    };
  }
  plan(profile, workload) {
    const name = this.selected(profile)[workload];
    const plan = this.plans.get(name);
    if (!plan) throw new Rejected(503, 'The saved model plan is unavailable. Select a configured plan.');
    return plan;
  }
  read(profile) {
    this.store.profile(profile);
    return { selected: this.selected(profile), plans: [...this.plans].map(([id, plan]) =>
      ({ id, model: plan.primary, loopbackOnly: plan.local, fallbacks: plan.fallbacks })) };
  }
  configure(profile, { chat, background }) {
    this.store.profile(profile);
    if (!this.plans.has(chat) || !this.plans.has(background)) throw new Rejected(400, 'Choose configured model plans.');
    this.store.run(`INSERT INTO model_preferences VALUES (?,?,?) ON CONFLICT(profile)
      DO UPDATE SET chat=excluded.chat,background=excluded.background`, profile, chat, background);
    return this.read(profile);
  }
}
