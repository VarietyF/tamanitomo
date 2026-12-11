import { mkdir, readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { resolve, join } from 'node:path';
import { lockInstance } from './instance-lock.mjs';
import { vaultSnapshot } from './vault-history.mjs';
import { createVault } from './vault.mjs';
import { Store } from './store.mjs';
import { createPiRuntime } from './pi-runtime.mjs';
import { Scheduler } from './scheduler.mjs';
import { OpenLoops } from './open-loops.mjs';
import { Hygiene } from './hygiene.mjs';
import { PrivateNotebook } from './private-notebook.mjs';
import { Investigations } from './investigations.mjs';
import { Projects } from './projects.mjs';
import { WorkWindow } from './work-window.mjs';
import { Relationship } from './relationship.mjs';
import { Sensors } from './sensors.mjs';
import { AdaptiveQuietHours } from './quiet-hours.mjs';
import { Outbox } from './outbox.mjs';
import { telegramDelivery, telegramIngress, telegramPhotoDownload } from './telegram.mjs';
import { Perspectives } from './perspectives.mjs';
import { Reflections } from './reflections.mjs';
import { Journal, dailyJournal } from './journal.mjs';
import { createSpeech } from './speech.mjs';
import { Albums } from './albums.mjs';
import { Photos } from './photos.mjs';
import { comfyImages, openAIImages } from './image-providers.mjs';
import { FictionalCast } from './fictional-cast.mjs';
import { LifeCalendar } from './life-calendar.mjs';
import { Presence, presenceRoutine } from './presence.mjs';
import { HealthWatch } from './health.mjs';
import { OffRecord } from './off-record.mjs';
import { Checkin } from './checkin.mjs';
import { createMaintenance } from './maintenance.mjs';
import { createService } from './service.mjs';

const directory = resolve(process.env.TAMANITOMO_DATA || 'data');
await mkdir(directory, { recursive: true, mode: 0o700 });
const token = process.env.TAMANITOMO_TOKEN || randomBytes(32).toString('base64url');
const port = Number(process.env.TAMANITOMO_PORT || 8770);
const model = process.env.TAMANITOMO_MODEL;
const routesConfig = process.env.TAMANITOMO_ROUTES;
const plansConfig = process.env.TAMANITOMO_MODEL_PLANS;
if (!model && !routesConfig && !plansConfig) throw new Error('Configure a model or model plans before starting.');
function resolveCredentials(input) {
  return input.map(({ credentialEnv, ...route }) => ({
    ...route,
    apiKey: credentialEnv ? process.env[credentialEnv] : undefined,
  }));
}
const routes = routesConfig && resolveCredentials(JSON.parse(routesConfig));
const routePlans = plansConfig && Object.fromEntries(Object.entries(JSON.parse(plansConfig))
  .map(([name, value]) => [name, resolveCredentials(value)]));
const unlock = lockInstance(directory);
const store = new Store(join(directory, 'companion.sqlite'));
const vault = createVault(directory, store);
await vault.recoverChanges();
const cast = new FictionalCast(store, profile => outbox.policy(profile).zone);
const presence = new Presence(store, { cast });
const calendar = new LifeCalendar(store, profile => outbox.policy(profile).zone);
const offRecord = new OffRecord(store, request => runtime.offRecord(request),
  { available: profile => Boolean(runtime.preferences.privatePlan(profile)) });
const sensors = new Sensors(store, { offRecord });
const relationship = new Relationship(store, offRecord);
const perspectives = new Perspectives(store);
const investigations = new Investigations(store, vault, { perspectives, zoneOf: profile => outbox.policy(profile).zone });
const loops = new OpenLoops(store, { zoneOf: profile => outbox.policy(profile).zone });
const runtime = await createPiRuntime({
  directory, store, presence, sensors, vault, loops, perspectives, investigations, model, routes, routePlans, allowRemoteFallback: process.env.TAMANITOMO_ALLOW_REMOTE_FALLBACK === '1',
  provider: process.env.TAMANITOMO_PROVIDER || 'openai',
  baseUrl: process.env.TAMANITOMO_BASE_URL,
  apiKey: process.env.TAMANITOMO_API_KEY,
  vision: process.env.TAMANITOMO_VISION === '1',
});
const transports = new Map();
let telegram;
if (process.env.TAMANITOMO_TELEGRAM_BOT_TOKEN) {
  const config = {
    botToken: process.env.TAMANITOMO_TELEGRAM_BOT_TOKEN,
    chatId: process.env.TAMANITOMO_TELEGRAM_CHAT_ID,
    profileId: process.env.TAMANITOMO_TELEGRAM_PROFILE,
  };
  const deliver = telegramDelivery(config);
  transports.set('telegram', deliver);
  const secret = process.env.TAMANITOMO_TELEGRAM_WEBHOOK_SECRET;
  if (secret) {
    if (!/^[A-Za-z0-9_-]{16,256}$/.test(secret)) throw new Error('Invalid Telegram webhook secret.');
    telegram = { secret: Buffer.from(secret), ingress: telegramIngress({
      ...config, store, ownerId: process.env.TAMANITOMO_TELEGRAM_OWNER_ID, deliver, downloadPhoto: telegramPhotoDownload(config),
    }) };
  }
}
const outbox = new Outbox(store, { transports, offRecord, sleepState: (profile, now) => sensors.sleepState(profile, now), onPolicyChange: (profile, policy) => scheduler.syncQuiet(profile, policy) });
const quietHours = new AdaptiveQuietHours(store, outbox);
const journal = new Journal(store);
const reflections = new Reflections(store, request => runtime.reflect(request), perspectives);
const projects = new Projects(store, vault);
const notebook = new PrivateNotebook(store, profile => Boolean(runtime.preferences.privatePlan(profile)));
const work = new WorkWindow(store, { vault, presence, sensors, loops, projects, investigations, cast, notebook, outbox,
  outreachTarget: profile => profile === process.env.TAMANITOMO_TELEGRAM_PROFILE && transports.has('telegram') ? 'telegram' : null,
  generate: request => runtime.independent(request),
});
const hygiene = new Hygiene(store);
const checkin = new Checkin(store, request => runtime.checkin(request));
const health = new HealthWatch(store, { directory });
const imageProviders = new Map();
if (process.env.TAMANITOMO_IMAGE_ENDPOINT) {
  imageProviders.set('openai-images', openAIImages({
    base: process.env.TAMANITOMO_IMAGE_ENDPOINT, model: process.env.TAMANITOMO_IMAGE_MODEL,
    key: process.env.TAMANITOMO_IMAGE_API_KEY,
  }));
}
if (process.env.TAMANITOMO_COMFY_WORKFLOW) {
  const workflow = JSON.parse(await readFile(process.env.TAMANITOMO_COMFY_WORKFLOW, 'utf8'));
  imageProviders.set('comfyui', comfyImages({
    base: process.env.TAMANITOMO_COMFY_URL || 'http://127.0.0.1:8188', workflow,
    promptNode: process.env.TAMANITOMO_COMFY_PROMPT_NODE, outputNode: process.env.TAMANITOMO_COMFY_OUTPUT_NODE,
  }));
}
const photos = new Photos(store, { providers: imageProviders });
const albums = new Albums(store);
const speech = process.env.TAMANITOMO_SPEECH_ENDPOINT && createSpeech({
  base: process.env.TAMANITOMO_SPEECH_ENDPOINT, key: process.env.TAMANITOMO_SPEECH_API_KEY,
  transcriptionModel: process.env.TAMANITOMO_TRANSCRIPTION_MODEL, speechModel: process.env.TAMANITOMO_SPEECH_MODEL,
  voice: process.env.TAMANITOMO_SPEECH_VOICE,
});
const handlers = createMaintenance();
handlers.set('window', request => work.window(request));
handlers.set('autonomy', request => work.autonomy(request));
handlers.set('hygiene', request => hygiene.run(request));
handlers.set('meters', request => relationship.run(request));
handlers.set('sensors', request => sensors.run(request));
const reflectionJobs = ['weekly', 'monthly', 'story'];
for (const kind of reflectionJobs) handlers.set(kind, request => reflections.run(kind, request));
handlers.set('quiet', request => quietHours.run(request));
handlers.set('timeline', request => photos.capture({ ...request, presence }));
handlers.set('timeline_cleanup', request => photos.cleanup(request));
const presenceJobs = ['pulse', 'wake', 'winddown'];
for (const kind of presenceJobs) handlers.set(kind, presenceRoutine(presence, kind, request => runtime.presence(request), calendar));
handlers.set('watch', request => health.run(request));
handlers.set('vault', vaultSnapshot(vault));
handlers.set('checkin', request => checkin.run(request));
handlers.set('daily', dailyJournal(journal, request => runtime.journal(request)));
handlers.set('dispatch', ({ profile }) => outbox.dispatch(profile));
const scheduler = new Scheduler(store, { handlers, modelJobs: ['daily', 'checkin', 'timeline', 'window', 'autonomy', ...presenceJobs, ...reflectionJobs] });
const service = createService({ store, runtime, scheduler, outbox, telegram, journal, vault, checkin, offRecord, health, photos, albums, speech, presence, quietHours, reflections, sensors, relationship, work, projects, investigations, calendar, cast, hygiene, loops, perspectives, token });
await new Promise((done, reject) => {
  service.server.once('error', reject);
  service.server.listen(port, '127.0.0.1', done);
});
scheduler.recover();
work.recover();
outbox.recover();
const replyRecovery = service.recoverReplies();
const timer = setInterval(() => {
  try { scheduler.pump(); } catch { console.error('Scheduler tick failed.'); }
}, 15_000);
console.log('Tamanitomo is running at http://127.0.0.1:' + service.server.address().port);
if (!process.env.TAMANITOMO_TOKEN) console.log('Access token for this run:', token);
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  try { await Promise.all([service.stop(), scheduler.drain(), replyRecovery, photos.stop()]); }
  finally { store.close(); unlock(); }
}
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
