import { Rejected } from './store.mjs';

export class ModelPreferences {
  constructor(store, plans) {
    this.store = store;
    this.plans = plans;
    store.db.exec(`CREATE TABLE IF NOT EXISTS model_preferences (
      profile TEXT PRIMARY KEY REFERENCES profiles(id), chat TEXT NOT NULL, background TEXT NOT NULL, private_plan TEXT
    ) STRICT`);
    if (!store.all('PRAGMA table_info(model_preferences)').some(row => row.name === 'private_plan')) {
      store.db.exec('ALTER TABLE model_preferences ADD COLUMN private_plan TEXT');
    }
  }
  selected(profile) {
    const row = this.store.one('SELECT chat,background,private_plan FROM model_preferences WHERE profile=?', profile);
    return {
      chat: row?.chat ?? 'default',
      background: row?.background ?? 'default',
      private: row?.private_plan ?? null,
    };
  }
  plan(profile, workload) {
    if (workload === 'private') {
      const plan = this.privatePlan(profile);
      if (!plan) throw new Rejected(503, 'Private chat requires a loopback-only model plan.');
      return plan;
    }
    const name = this.selected(profile)[workload];
    const plan = this.plans.get(name);
    if (!plan) throw new Rejected(503, 'The saved model plan is unavailable. Select a configured plan.');
    return plan;
  }
  privatePlan(profile) {
    const current = this.selected(profile);
    const plan = this.plans.get(current.private ?? current.chat);
    return plan?.local ? plan : null;
  }
  read(profile) {
    this.store.profile(profile);
    return { selected: this.selected(profile), privateAvailable: Boolean(this.privatePlan(profile)), plans: [...this.plans].map(([id, plan]) =>
      ({ id, model: plan.primary, loopbackOnly: plan.local, fallbacks: plan.fallbacks })) };
  }
  configure(profile, { chat, background, private: requested }) {
    this.store.profile(profile);
    if (!this.plans.has(chat) || !this.plans.has(background)) throw new Rejected(400, 'Choose configured model plans.');
    const privatePlan = requested === undefined ? this.selected(profile).private : requested;
    if (privatePlan !== null && !this.plans.get(privatePlan)?.local) throw new Rejected(400, 'Choose a loopback-only private plan.');
    this.store.run(`INSERT INTO model_preferences VALUES (?,?,?,?) ON CONFLICT(profile)
      DO UPDATE SET chat=excluded.chat,background=excluded.background,private_plan=excluded.private_plan`, profile, chat, background, privatePlan);
    return this.read(profile);
  }
}
