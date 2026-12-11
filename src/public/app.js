const el = id => document.getElementById(id);
let token = '';
let profile = '';
let conversation = '';
let current = null;
let revision = 0;
let panel = 'chat';
let privateSession = null;
let privateHistory = [];
let privateCandidates = [];
const photoUrls = new Set();
const chatImageUrls = new Set();
const albumUrls = new Set();
let speech = {};
let recording;
let playbackUrl;
let listening = 0;
let vaultVersion = null;
let currentEpisode = null;
const finalStates = new Set(['completed', 'cancelled', 'failed', 'interrupted']);

async function api(path, init = {}) {
  const headers = { Authorization: 'Bearer ' + token };
  if (init.body) headers['Content-Type'] = 'application/json';
  Object.assign(headers, init.headers);
  const response = await fetch('/api' + path, { ...init, headers });
  if (!response.ok) throw new Error((await response.json()).error);
  if (init.raw || path.includes('/events')) return response;
  return response.json();
}

function say(text) { el('status').textContent = text; }
function render(speaker, content, attachments = [], guidance = []) {
  const article = document.createElement('article');
  article.dataset.speaker = speaker;
  const name = document.createElement('strong');
  name.textContent = speaker === 'owner' ? 'You' : el('profiles').selectedOptions[0]?.textContent || 'Companion';
  const body = document.createElement('p');
  body.textContent = content;
  article.append(name, body);
  for (const item of guidance) {
    const label = document.createElement('small');
    label.textContent = item.applied ? 'Run guidance' : 'Guidance not applied';
    const note = document.createElement('p');
    note.textContent = item.content;
    article.append(label, note);
  }
  for (const attachment of attachments) {
    const view = document.createElement('button');
    view.type = 'button';
    view.textContent = 'View attached image ' + attachment.name;
    const owner = profile;
    view.addEventListener('click', () => void (async () => {
      view.disabled = true;
      const response = await api('/profiles/' + owner + '/attachments/' + attachment.id, { raw: true });
      const blob = await response.blob();
      if (profile !== owner || !article.isConnected) return;
      const url = URL.createObjectURL(blob);
      chatImageUrls.add(url);
      const image = document.createElement('img');
      image.src = url;
      image.alt = attachment.name;
      view.replaceWith(image);
    })().catch(error => { view.disabled = false; say(error.message); }));
    article.append(view);
  }

  if (speaker === 'companion' && speech.speak && content) {
    const play = document.createElement('button');
    play.type = 'button';
    play.textContent = 'Play reply';
    const owner = profile;
    const target = conversation;
    play.addEventListener('click', () => void playReply(owner, target, content).catch(error => say(error.message)));
    article.append(play);
  }
  el('messages').append(article);
  return body;
}

function options(id, rows, label) {
  el(id).replaceChildren(...rows.map(row => new Option(row[label], row.id)));
}
function path() { return '/profiles/' + profile; }
function post(body) { return { method: 'POST', body: JSON.stringify(body) }; }

async function profiles(prefer) {
  const rows = await api('/profiles');
  options('profiles', rows, 'name');
  if (rows.some(row => row.id === prefer)) el('profiles').value = prefer;
  await openProfile();
}

function showImageInput(enabled) {
  el('chat-images').hidden = !enabled;
  const input = el('chat').elements.files;
  input.disabled = !enabled;
  if (!enabled) input.value = '';
}
function clearChatImages() {
  for (const url of chatImageUrls) URL.revokeObjectURL(url);
  chatImageUrls.clear();
}

async function openProfile() {
  clearPhotoUrls();
  clearAudio();
  clearChatImages();
  showImageInput(false);
  speech = {};
  profile = el('profiles').value;
  privateSession = null;
  privateHistory = [];
  el('private-chat').reset();
  el('private-messages').replaceChildren();
  el('private-kept').replaceChildren();
  showPrivateCandidates([]);
  el('transcript-search').reset();
  el('transcript-results').replaceChildren();
  resetVault();
  vaultNotes = [];
  options('vault-folders', [{ id: '', path: 'All folders' }], 'path');
  el('vault-folder-move').hidden = true;
  el('vault-folder-move').reset();
  el('vault-trash-list').replaceChildren();
  el('vault-pending-moves').replaceChildren();
  currentEpisode = null;
  el('calendar-range').reset();
  conversation = '';
  ++revision;
  el('messages').replaceChildren();
  el('chat').hidden = true;
  el('new').disabled = !profile;
  el('tool-review').hidden = true;
  el('tool-review').open = false;
  el('tool-review-list').replaceChildren();
  if (!profile) { options('conversations', [], 'place'); return; }
  const id = profile;
  const [rows, features, imageCapability] = await Promise.all([
    api(path() + '/conversations'), api(path() + '/speech'), api(path() + '/attachments'),
  ]);
  if (profile !== id) return;
  speech = features;
  showImageInput(imageCapability.images);
  options('conversations', rows, 'place');
  await openConversation();
  await refreshPanel();
}

async function openConversation() {
  clearAudio();
  clearChatImages();
  const view = ++revision;
  conversation = el('conversations').value;
  el('chat').hidden = !conversation;
  el('send').disabled = Boolean(current && current.conversation === conversation);
  el('cancel').disabled = !el('send').disabled;
  el('messages').replaceChildren();
  el('record-voice').hidden = !speech.transcribe || !conversation || !globalThis.MediaRecorder || !navigator.mediaDevices;
  el('turn-timing').hidden = true;
  el('turn-timing-list').replaceChildren();
  if (!conversation) return;
  const target = path() + '/conversations/' + conversation;
  const [messages, timing] = await Promise.all([api(target + '/messages'), api(target + '/timing')]);
  if (view !== revision) return;
  messages.forEach(row => render(row.speaker, row.content, row.attachments, row.guidance));
  el('turn-timing').hidden = !timing.length;
  for (const row of timing) {
    const tools = Object.entries(row.tools).map(([name, count]) =>
      name + ' × ' + count.calls + (count.errors ? ' (' + count.errors + ' errors)' : ''));
    const usage = row.reportedUsage
      ? [row.input + row.cacheRead + row.cacheWrite + ' input tokens', row.cacheRead + ' from cache', row.output + ' output tokens']
      : ['Token usage unavailable'];
    const estimate = row.checkedTextRequests
      ? [row.largestTextRequestUnits + ' / ' + row.textRequestBudget + ' estimated text units']
      : [];
    el('turn-timing-list').append(formatArticle(new Date(row.created).toLocaleString() + ' · ' + row.state,
      [row.firstTextMs === null ? 'No streamed text' : row.firstTextMs + ' ms to first text',
        row.durationMs + ' ms total', ...usage, ...estimate, ...tools].join(' · ')));
  }
}

async function consume(response, active, paragraph) {
  let buffer = '';
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return;
      buffer += part.value;
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const fields = Object.fromEntries(buffer.slice(0, boundary).split('\n').map(line => {
          const pivot = line.indexOf(':');
          return [line.slice(0, pivot), line.slice(pivot + 1).trimStart()];
        }));
        buffer = buffer.slice(boundary + 2);
        active.cursor = fields.id;
        if (fields.event === 'delta' && active.view === revision) paragraph.append(JSON.parse(fields.data).text);
        if (fields.event?.startsWith('approval.') && active.view === revision) {
          void refreshToolReview().catch(error => say(error.message));
        }
        if (finalStates.has(fields.event) && active.view === revision) {
          say(JSON.parse(fields.data).error || (fields.event === 'completed' ? '' : fields.event));
        }
      }
    }
  } finally { reader.releaseLock(); }
}

function formatArticle(title, summary) {
  const article = document.createElement('article');
  const label = document.createElement('h3');
  label.textContent = title;
  const content = document.createElement('p');
  content.textContent = summary;
  article.append(label, content);
  return article;
}

const reviewLabels = {
  record_commitment: 'Save a commitment',
  record_open_loop: 'Save an open loop',
  answer_investigation: 'Save an investigation answer',
};

async function refreshToolReview() {
  const selected = profile;
  if (!selected) return;
  const target = '/profiles/' + selected + '/tool-review';
  const review = await api(target);
  if (selected !== profile) return;
  el('tool-review').hidden = false;
  el('tool-review-enabled').checked = review.enabled;
  el('tool-review-count').textContent = review.pending.length ? ' (' + review.pending.length + ' pending)' : '';
  if (review.pending.length) el('tool-review').open = true;
  el('tool-review-list').replaceChildren(...review.pending.map(item => {
    const details = Object.entries(item.arguments).map(([field, value]) => field + ' · ' + value).join('\n');
    const card = formatArticle(reviewLabels[item.tool] ?? item.tool, details);
    for (const [choice, title] of [['once', 'Approve once'], ['deny', 'Deny']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = title;
      button.addEventListener('click', () => void (async () => {
        await api(target + '/' + item.request_id, post({ choice }));
        if (selected === profile) await refreshToolReview();
      })().catch(error => say(error.message)));
      card.append(button);
    }
    return card;
  }));
}

function openPanel(name) {
  clearPhotoUrls();
  if (name !== 'chat') clearAudio();
  panel = name;
  for (const id of ['chat', 'journal', 'jobs', 'vault', 'memory', 'private', 'photos', 'home']) el(id + '-panel').hidden = id !== name;
  return refreshPanel();
}

async function refreshPanel() {
  const view = panel;
  const selected = profile;
  if (view === 'chat') return refreshToolReview();
  if (view === 'home') {
    el('presence-current').replaceChildren();
    el('wardrobe').replaceChildren();
    if (!selected) return;
    const prefix = '/profiles/' + selected;
    const day = el('calendar-range').elements.day.value;
    const [life, garments, sensors, relationship, models, calendar, company] = await Promise.all([
      api(prefix + '/presence'), api(prefix + '/wardrobe'), api(prefix + '/sensors'), api(prefix + '/relationship'), api(prefix + '/model-settings'),
      api(prefix + '/calendar' + (day ? '?day=' + encodeURIComponent(day) : '')),
      api(prefix + '/cast'),
    ]);
    if (selected !== profile || view !== panel) return;
    currentEpisode = life.current;
    displayCalendar(selected, calendar);
    displayCompany(selected, company);
    const episodeForm = el('presence-update').elements;
    for (const name of ['phase', 'scope', 'activity', 'location', 'mood', 'durationMinutes']) {
      episodeForm[name].value = currentEpisode?.[name] ?? '';
    }
    if (!currentEpisode) { episodeForm.phase.value = 'awake'; episodeForm.scope.value = 'private'; }
    episodeForm.outfit.replaceChildren(...garments.map(item => new Option(item.name, item.id, false,
      Boolean(currentEpisode?.outfit.includes(item.id)))));
    episodeForm.people.replaceChildren(...company.map(item => new Option(item.name, item.id, false,
      Boolean(currentEpisode?.people.includes(item.id)))));
    for (const scene of life.history.slice(0, 10)) {
      const description = new Date(scene.at).toLocaleString() + ' · ' + scene.phase + ' · ' + scene.mood;
      const duration = scene.durationMinutes === null ? '' : ' · ' + scene.durationMinutes + ' min expected';
      el('presence-current').append(formatArticle(scene.activity, description + duration + '\n' + scene.location));
    }
    const sensorForm = el('sensor-settings').elements;
    for (const key of ['daylight', 'weather', 'contact', 'sleep']) sensorForm[key].checked = Boolean(sensors.policy[key]);
    el('sleep-report').hidden = !sensors.policy.sleep;
    sensorForm.latitude.value = sensors.policy.latitude ?? '';
    sensorForm.location.value = sensors.policy.location ?? '';
    el('sensor-readings').replaceChildren(...sensors.readings.map(row => {
      const summary = Object.entries(row.data ?? {}).filter(([, value]) => value !== null)
        .map(([key, value]) => key + ': ' + (['lastAt', 'since', 'checked'].includes(key) ? new Date(value).toLocaleString() : value))
        .join(' · ');
      return formatArticle(row.name + (row.state === 'unavailable' ? ' · unavailable' : ''), summary);
    }));
    displayRelationship(relationship);
    const modelSettings = el('model-settings').elements;
    for (const workload of ['chat', 'background']) {
      const field = modelSettings[workload];
      field.replaceChildren(...models.plans.map(plan =>
        new Option(plan.id + ' · ' + plan.model + (plan.loopbackOnly ? ' · loopback' : ''), plan.id)));
      if (!models.plans.some(plan => plan.id === models.selected[workload])) {
        field.prepend(new Option(models.selected[workload] + ' · unavailable', models.selected[workload]));
      }
      field.value = models.selected[workload];
    }
    const privateChoice = modelSettings.private;
    const localPlans = models.plans.filter(plan => plan.loopbackOnly);
    privateChoice.replaceChildren(new Option('Use conversation model when local', ''), ...localPlans.map(plan =>
      new Option(plan.id + ' · ' + plan.model, plan.id)));
    if (models.selected.private && !localPlans.some(plan => plan.id === models.selected.private)) {
      privateChoice.append(new Option(models.selected.private + ' · unavailable', models.selected.private));
    }
    privateChoice.value = models.selected.private ?? '';
    for (const garment of garments) el('wardrobe').append(formatArticle(garment.name, garment.coverage));
    return;
  }
  if (view === 'photos') {
    await showPhotos(selected);
    return;
  }
  if (view === 'private') {
    if (!selected) return;
    const prefix = '/profiles/' + selected + '/private';
    const [row, saved] = await Promise.all([api(prefix), api(prefix + '/kept')]);
    if (selected === profile && view === panel) { displayPrivate(row); displayKeptLines(selected, saved); }
    return;
  }
  if (view === 'memory') {
    el('held-facts').replaceChildren();
    el('accepted-facts').replaceChildren();
    el('open-loops').replaceChildren();
    el('companion-perspectives').replaceChildren();
    if (!selected) return;
    const prefix = '/profiles/' + selected;
    const [held, facts, loops, perspectives] = await Promise.all([
      api(prefix + '/held-facts'), api(prefix + '/facts'), api(prefix + '/loops'), api(prefix + '/perspectives'),
    ]);
    if (selected !== profile || view !== panel) return;
    function action(label, address, data) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.addEventListener('click', async () => {
        if (profile !== selected) return;
        btn.disabled = true;
        try { await api(prefix + address, post(data)); await refreshPanel(); }
        catch (error) { say(error.message); }
        finally { btn.disabled = false; }
      });
      return btn;
    }
    displayPerspectives(selected, perspectives);
    el('held-facts').replaceChildren(...held.map(item => {
      const row = formatArticle(item.statement, item.quote);
      row.append(action('Accept', '/held-facts/' + item.id + '/review', { decision: 'accept' }),
        action('Dismiss', '/held-facts/' + item.id + '/review', { decision: 'dismiss' }));
      return row;
    }));
    el('accepted-facts').replaceChildren(...facts.map(item => {
      const row = formatArticle(item.statement, item.quote);
      row.append(action('Forget', '/facts/' + item.id + '/forget', {}));
      return row;
    }));
    el('open-loops').replaceChildren(...loops.map(loop => {
      const row = formatArticle(loop.title + ' · ' + loop.state,
        [loop.detail, loop.gentleUse, loop.due ? new Date(loop.due).toLocaleString() : ''].filter(Boolean).join(' · '));
      const choices = { open: ['paused', 'closed'], paused: ['open', 'closed'], closed: ['open'] };
      const labels = { open: 'Reopen', paused: 'Pause', closed: 'Close' };
      for (const state of choices[loop.state]) {
        row.append(action(labels[state], '/loops/' + loop.id, { state, version: loop.version, key: crypto.randomUUID() }));
      }
      return row;
    }));
    return;
  }
  if (view === 'vault') {
    if (!selected) return;
    const prefix = '/profiles/' + selected + '/vault';
    const [notes, folders, trash, moves] = await Promise.all([
      api(prefix), api(prefix + '/folders'), api(prefix + '/trash'), api(prefix + '/moves'),
    ]);
    if (selected !== profile || view !== panel) return;
    const folder = el('vault-folders').value;
    const note = el('vault-notes').value;
    vaultNotes = notes;
    options('vault-folders', [{ id: '', path: 'All folders' }, ...folders.map(path => ({ id: path, path }))], 'path');
    if (folders.includes(folder)) el('vault-folders').value = folder;
    filterVaultNotes(note);
    el('vault-pending-moves').replaceChildren(...moves.map(move => {
      const row = formatArticle('Unfinished move', move.source + ' → ' + move.destination);
      const resume = document.createElement('button');
      resume.type = 'button';
      resume.textContent = 'Resume move';
      resume.addEventListener('click', () => void (async () => {
        await api(prefix + '/resume-move', post({ id: move.id }));
        if (selected !== profile || panel !== 'vault') return;
        resetVault();
        await refreshPanel();
        say('Vault move completed.');
      })().catch(error => say(error.message)));
      row.append(resume);
      return row;
    }));
    el('vault-trash-list').replaceChildren(...trash.map(item => {
      const row = formatArticle(item.path, new Date(item.created).toLocaleString());
      const restore = document.createElement('button');
      restore.type = 'button';
      restore.textContent = 'Restore ' + item.path;
      restore.addEventListener('click', () => void (async () => {
        const result = await api(prefix + '/restore', post({ id: item.id }));
        if (selected !== profile || panel !== 'vault') return;
        await refreshPanel();
        await readVault(result.restored);
        say('Vault note restored.');
      })().catch(error => say(error.message)));
      row.append(restore);
      return row;
    }));
    return;
  }
  const list = el(view === 'journal' ? 'journal-entries' : 'jobs-list');
  list.replaceChildren();
  if (!profile) return;
  const [rows, health, outreach, quiet, reflections, work, notes, months, outbox, projects, models, investigations, perspectives] = await Promise.all([
    api('/profiles/' + selected + '/' + view),
    view === 'jobs' ? api('/profiles/' + selected + '/health') : null,
    view === 'jobs' ? api('/profiles/' + selected + '/outreach') : null,
    view === 'jobs' ? api('/profiles/' + selected + '/outreach/quiet-history') : null,
    view === 'journal' ? api('/profiles/' + selected + '/reflections') : null,
    view === 'journal' ? api('/profiles/' + selected + '/work') : null,
    view === 'journal' ? api('/profiles/' + selected + '/vault') : null,
    view === 'journal' ? api('/profiles/' + selected + '/archive') : null,
    view === 'jobs' ? api('/profiles/' + selected + '/outbox') : null,
    view === 'journal' ? api('/profiles/' + selected + '/projects') : null,
    view === 'jobs' ? api('/profiles/' + selected + '/model-settings') : null,
    view === 'journal' ? api('/profiles/' + selected + '/investigations') : null,
    view === 'journal' ? api('/profiles/' + selected + '/perspectives') : null,
  ]);
  if (selected !== profile || view !== panel) return;
  if (view === 'journal') {
    el('journal-note').elements.day.value ||= new Date().toISOString().slice(0, 10);
    list.replaceChildren(...rows.map(entry => formatArticle(entry.day, entry.content)));
    el('reflections').replaceChildren(...reflections.map(entry => formatArticle(entry.kind + ' · ' + entry.start_day, entry.content)));
    displayWork(selected, work, notes);
    displayProjects(selected, projects, notes);
    displayInvestigations(selected, investigations, notes, perspectives);
    const archive = el('archive-month');
    archive.replaceChildren(new Option('Choose a month', ''), ...months.map(row =>
      new Option(row.month + ' · ' + row.journal + ' journal, ' + row.activities + ' work', row.month)));
    el('archive-entries').replaceChildren();
  } else {
    displayRoutineModels(models);
    const form = el('outreach-settings').elements;
    form.enabled.checked = Boolean(outreach.enabled);
    form.cap.value = outreach.cap;
    form.zone.value = outreach.zone;
    form.quietStart.value = clockTime(outreach.quiet_start);
    form.quietEnd.value = clockTime(outreach.quiet_end);
    form.adaptive.checked = Boolean(outreach.adaptive);
    el('job-defaults').elements.zone.value = rows.length ? outreach.zone : Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    el('quiet-history').replaceChildren(...quiet.map(row => formatArticle(
      new Date(row.occurrence).toLocaleDateString(),
      clockTime(row.old_start) + '–' + clockTime(row.old_end) + ' → ' + clockTime(row.new_start) + '–' + clockTime(row.new_end),
    )));
    el('outreach-queue').replaceChildren(...outbox.slice(0, 10).map(row =>
      formatArticle(row.state + ' · ' + row.target, row.body)));
    const descriptions = {
      job: item => item.job + ': ' + item.state,
      delivery: item => item.count + ' unconfirmed or failed deliveries',
      recall: item => item.count + ' sampled owner messages could not be recalled',
      recall_unavailable: () => 'Past-message recall could not be checked',
      low_disk: () => 'Disk space is low',
      disk_unavailable: () => 'Disk space could not be checked',
    };
    el('job-health').textContent = health?.checked === null ? ''
      : health.findings.map(item => descriptions[item.kind]?.(item)).filter(Boolean).join(' · ');
    displayRecallDrill(health.recall);
    list.replaceChildren(...rows.map(entry => {
      const row = formatArticle(entry.kind, entry.expression + ' · ' + entry.zone + ' · ' + (entry.paused ? 'Paused' : 'Enabled'));
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.textContent = 'Edit schedule';
      edit.addEventListener('click', () => {
        const { elements } = el('job-form');
        elements.kind.value = entry.kind;
        elements.expression.value = entry.expression;
        elements.zone.value = entry.zone;
        elements.enabled.checked = !entry.paused;
        elements.expression.focus();
      });
      row.append(edit);
      return row;
    }));
  }
}

function handle(id, event, fn) {
  el(id).addEventListener(event, async e => {
    e.preventDefault();
    try { await fn(e); }
    catch (error) { say(error.message); }
  });
}

handle('tool-review-refresh', 'click', refreshToolReview);
handle('tool-review-settings', 'submit', async () => {
  const selected = profile;
  await api('/profiles/' + selected + '/tool-review', post({ enabled: el('tool-review-enabled').checked }));
  if (selected === profile) await refreshToolReview();
});

handle('access', 'submit', async () => {
  token = el('token').value;
  await profiles();
  el('token').value = '';
  el('workspace').hidden = false;
  say('');
});
handle('profile', 'submit', async e => {
  const row = await api('/profiles', post(Object.fromEntries(new FormData(e.target))));
  e.target.reset();
  await profiles(row.id);
});
handle('profiles', 'change', openProfile);
handle('conversations', 'change', openConversation);
handle('new', 'click', async () => {
  const selected = profile;
  const row = await api(path() + '/conversations', post({}));
  if (profile !== selected) return;
  await openProfile();
  el('conversations').value = row.id;
  await openConversation();
});
handle('chat', 'submit', async e => {
  if (current) return;
  const input = e.target.elements.text;
  const message = input.value;
  const chooser = e.target.elements.files;
  const files = Array.from(chooser.files);
  const limit = 3 * 1024 * 1024;
  if (files.length > 3 || files.some(file => file.size > limit) ||
      files.reduce((total, file) => total + file.size, 0) > 2 * limit) {
    throw new Error('Choose up to three images, each at most 3 MiB and at most 6 MiB together.');
  }
  const active = { profile, conversation, view: revision, cursor: 0 };
  current = active;
  el('send').disabled = true;
  say(files.length ? 'Uploading images…' : 'Waiting for reply…');
  const attachments = [];
  const scope = '/profiles/' + active.profile;
  try {
    for (const file of files) {
      if (active.view !== revision) return;
      const row = await api(scope + '/attachments?name=' + encodeURIComponent(file.name), {
        method: 'POST', headers: { 'Content-Type': file.type, 'Idempotency-Key': crypto.randomUUID() }, body: file,
      });
      attachments.push(row);
    }
    if (active.view !== revision) return;
    if (files.length) say('Waiting for reply…');
    active.operation = await api(scope + '/conversations/' + active.conversation + '/turns',
      post({ key: crypto.randomUUID(), text: message, ...(attachments.length ? { attachments: attachments.map(row => row.id) } : {}) }));
    if (active.view === revision) {
      input.value = '';
      chooser.value = '';
      render('owner', message, attachments);
    }
    const paragraph = active.view === revision ? render('companion', '') : document.createElement('p');
    el('cancel').disabled = active.view !== revision;
    const url = '/profiles/' + active.profile + '/operations/' + active.operation.id;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await consume(await api(url + '/events?after=' + active.cursor), active, paragraph);
        const row = await api(url);
        if (finalStates.has(row.state)) break;
        if (attempt === 2) throw new Error('The turn is still running. Reload its conversation to check progress.');
      } catch (error) {
        if (attempt === 2) throw error;
      }
    }
  } finally {
    if (!active.operation) await Promise.allSettled(attachments.map(row =>
      api(scope + '/attachments/' + row.id, { method: 'DELETE' })));
    current = null;
    el('send').disabled = false;
    el('cancel').disabled = true;
    if (active.view === revision && active.operation) await openConversation();
  }
});
handle('cancel', 'click', async () => {
  if (current?.operation) await api('/profiles/' + current.profile + '/operations/' + current.operation.id + '/cancel', { method: 'POST' });
});

for (const name of ['chat', 'journal', 'jobs', 'vault', 'memory', 'private', 'photos', 'home']) handle('show-' + name, 'click', () => openPanel(name));
handle('journal-note', 'submit', async e => {
  if (!profile) return;
  const fields = Object.fromEntries(new FormData(e.target));
  await api(path() + '/journal', post({ ...fields, key: crypto.randomUUID() }));
  e.target.elements.content.value = '';
  await refreshPanel();
});
handle('job-form', 'submit', async e => {
  if (!profile) return;
  const { kind, expression, zone, enabled } = e.target.elements;
  await api(path() + '/jobs', post({ kind: kind.value, expression: expression.value, zone: zone.value, paused: !enabled.checked }));
  await refreshPanel();
});

let vaultNotes = [];
let vaultFileAttempt;
function filterVaultNotes(preferred) {
  const folder = el('vault-folders').value;
  el('vault-folder-move').hidden = !folder;
  const notes = vaultNotes.filter(path => !folder || path.startsWith(folder + '/'));
  options('vault-notes', notes.map(path => ({ id: path, path })), 'path');
  if (notes.includes(preferred)) el('vault-notes').value = preferred;
}

let vaultShared = false;
let vaultMoveAttempt;
function showVaultSharing(shared, available) {
  vaultShared = shared;
  const control = el('vault-share');
  control.disabled = !available;
  control.textContent = shared ? 'Stop sharing with companion' : 'Share saved version with companion';
}
function resetVault() {
  showVaultSharing(false, false);
  el('vault-related').disabled = true;
  el('vault-download').disabled = true;
  el('vault-copy').disabled = true;
  el('vault-trash').disabled = true;
  el('vault-search-results').replaceChildren();
  el('vault-search').reset();
  el('vault-backlinks').replaceChildren();
  vaultVersion = null;
  vaultMoveAttempt = undefined;
  el('vault-move').hidden = true;
  el('vault-move').reset();
  const form = el('vault-form');
  form.reset();
  form.elements.notePath.readOnly = false;
}

handle('vault-folder-create', 'submit', async e => {
  const selected = profile;
  const folder = e.target.elements.folder.value.trim();
  await api('/profiles/' + selected + '/vault/mkdir', post({ path: folder }));
  if (selected !== profile || panel !== 'vault') return;
  e.target.reset();
  await refreshPanel();
  el('vault-folders').value = folder;
  filterVaultNotes();
  say('Vault folder created.');
});
handle('vault-folders', 'change', () => {
  el('vault-folder-move').reset();
  filterVaultNotes();
});
handle('vault-folder-move', 'submit', async e => {
  const selected = profile;
  const source = el('vault-folders').value;
  const dest = e.target.elements.destination.value.trim();
  if (!selected || !source) return;
  const fingerprint = JSON.stringify([selected, 'folder', source, dest]);
  if (vaultMoveAttempt?.fingerprint !== fingerprint) vaultMoveAttempt = { fingerprint, key: crypto.randomUUID() };
  const moved = await api('/profiles/' + selected + '/vault/move',
    post({ kind: 'folder', path: source, dest, key: vaultMoveAttempt.key }));
  if (profile !== selected || panel !== 'vault') return;
  resetVault();
  e.target.reset();
  await refreshPanel();
  el('vault-folders').value = moved.path;
  filterVaultNotes();
  say('Folder moved. Updated links: ' + moved.rewritten + '. Ambiguous links: ' + moved.ambiguous + '.');
});


async function savedNoteAction(action) {
  const selected = profile;
  const path = el('vault-form').elements.notePath.value;
  const version = vaultVersion;
  if (!selected || !version) return;
  const name = JSON.stringify([selected, path, version, action]);
  if (vaultFileAttempt?.name !== name) vaultFileAttempt = { name, key: crypto.randomUUID() };
  const result = await api('/profiles/' + selected + '/vault/' + action, post({ path, version, key: vaultFileAttempt.key }));
  if (selected !== profile || panel !== 'vault') return;
  vaultFileAttempt = undefined;
  if (action === 'trash') resetVault();
  await refreshPanel();
  if (result.duplicated) await readVault(result.duplicated);
  say(action === 'trash' ? 'Saved note moved to trash.' : 'Vault note duplicated.');
}
async function downloadVault(path, name) {
  const selected = profile;
  const response = await api('/profiles/' + selected + '/vault/' + path, { raw: true });
  const blob = await response.blob();
  if (selected !== profile) return;
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
handle('vault-export', 'click', () => downloadVault('export', 'companion-vault.zip'));
handle('vault-download', 'click', () => {
  const file = el('vault-form').elements.notePath.value;
  return downloadVault('download?path=' + encodeURIComponent(file), file.split('/').at(-1));
});
handle('vault-copy', 'click', () => savedNoteAction('duplicate'));
handle('vault-trash', 'click', () => savedNoteAction('trash'));

handle('vault-new', 'click', () => {
  resetVault();
  const field = el('vault-form').elements.notePath;
  const folder = el('vault-folders').value;
  if (folder) field.value = folder + '/';
  field.focus();
});
async function readVault(address) {
  const selected = profile;
  if (!selected || !address) return;
  const result = await api('/profiles/' + selected + '/vault?path=' + encodeURIComponent(address));
  if (profile !== selected || panel !== 'vault') return;
  vaultVersion = result.version;
  const form = el('vault-form');
  form.elements.notePath.value = address;
  form.elements.notePath.readOnly = true;
  form.elements.content.value = result.content;
  showVaultSharing(result.shared, true);
  el('vault-move').hidden = false;
  el('vault-related').disabled = false;
  el('vault-download').disabled = false;
  el('vault-copy').disabled = false;
  el('vault-trash').disabled = false;
  el('vault-backlinks').replaceChildren();
}
handle('vault-open', 'click', () => readVault(el('vault-notes').value));
handle('vault-form', 'submit', async e => {
  const selected = profile;
  if (!selected) return;
  const { notePath, content } = e.target.elements;
  const previous = vaultVersion;
  const result = await api('/profiles/' + selected + '/vault?path=' + encodeURIComponent(notePath.value), {
    method: 'PUT', body: JSON.stringify({ content: content.value, version: vaultVersion }),
  });
  if (profile !== selected) return;
  vaultVersion = result.version;
  notePath.readOnly = true;
  showVaultSharing(previous === result.version && vaultShared, true);
  el('vault-move').hidden = false;
  el('vault-related').disabled = false;
  el('vault-download').disabled = false;
  el('vault-copy').disabled = false;
  el('vault-trash').disabled = false;
  say('Vault note saved.');
  await refreshPanel();
});

handle('vault-move', 'submit', async e => {
  const selected = profile;
  const source = el('vault-form').elements.notePath.value;
  const dest = e.target.elements.destination.value.trim();
  if (!selected || !vaultVersion) return;
  const fingerprint = JSON.stringify([selected, source, dest, vaultVersion]);
  if (vaultMoveAttempt?.fingerprint !== fingerprint) vaultMoveAttempt = { fingerprint, key: crypto.randomUUID() };
  const moved = await api('/profiles/' + selected + '/vault/move',
    post({ path: source, dest, version: vaultVersion, key: vaultMoveAttempt.key }));
  if (profile !== selected || panel !== 'vault') return;
  e.target.reset();
  await refreshPanel();
  await readVault(moved.path);
  say('Note moved. Updated links: ' + moved.rewritten + '. Ambiguous links: ' + moved.ambiguous + '.');
});

handle('vault-share', 'click', async () => {
  const selected = profile;
  const { notePath } = el('vault-form').elements;
  const address = notePath.value;
  const version = vaultVersion;
  const result = await api('/profiles/' + selected + '/vault/share?path=' + encodeURIComponent(address),
    post({ version, enabled: !vaultShared }));
  if (selected === profile && notePath.value === address && version === vaultVersion) {
    showVaultSharing(result.shared, true);
    say(result.shared ? 'This saved version is available to the companion’s model.' : 'Sharing ended.');
  }
});

function displayPrivate(row) {
  if (privateSession?.id !== row?.id) {
    privateHistory = [];
    el('private-messages').replaceChildren();
    showPrivateCandidates([]);
  }
  privateSession = row;
  el('private-start').hidden = Boolean(row) || !profile;
  el('private-end').hidden = !row;
  el('private-chat').hidden = !row;
}

handle('private-start', 'click', async () => {
  const selected = profile;
  const row = await api('/profiles/' + selected + '/private', post({}));
  if (profile === selected) displayPrivate(row);
});
handle('private-end', 'click', async () => {
  if (!privateSession) return;
  const selected = profile;
  await api('/profiles/' + selected + '/private/' + privateSession.id + '/end', post({}));
  if (profile === selected) {
    displayPrivate(null);
    el('private-chat').reset();
  }
});
handle('private-chat', 'submit', async e => {
  if (!privateSession) return;
  const active = privateSession.id;
  const selected = profile;
  const input = e.target.elements.text.value;
  el('private-send').disabled = true;
  el('private-end').disabled = true;
  try {
    const { reply, keepable } = await api('/profiles/' + selected + '/private/' + active + '/turns',
      post({ text: input, history: privateHistory.slice(-8) }));
    if (selected !== profile || privateSession?.id !== active) return;
    showPrivateCandidates(keepable);
    privateHistory.push({ speaker: 'owner', content: input }, { speaker: 'companion', content: reply });
    privateHistory = privateHistory.slice(-10);
    e.target.reset();
    el('private-messages').append(formatArticle('You', input), formatArticle('Companion', reply));
  } finally {
    el('private-send').disabled = false;
    el('private-end').disabled = false;
  }
});

function clearPhotoUrls() {
  for (const url of photoUrls) URL.revokeObjectURL(url);
  photoUrls.clear();
  clearAlbumPreviews();
}

async function showPhotos(selected) {
  clearPhotoUrls();
  const gallery = el('photo-gallery');
  gallery.replaceChildren();
  if (!selected) return;
  const prefix = '/profiles/' + selected + '/photos';
  const [{ providers, photos }, policy, albums] = await Promise.all([
    api(prefix), api('/profiles/' + selected + '/photo-timeline'), api('/profiles/' + selected + '/albums'),
  ]);
  if (profile !== selected || panel !== 'photos') return;
  const dropdown = el('photo-generate').elements.provider;
  const previous = dropdown.value;
  dropdown.replaceChildren(...providers.map(name => new Option(name, name)));
  if (providers.includes(previous)) dropdown.value = previous;
  const timeline = el('photo-timeline').elements;
  timeline.provider.replaceChildren(new Option('Choose a generator', ''), ...providers.map(name => new Option(name, name)));
  timeline.provider.value = policy.provider;
  timeline.enabled.checked = Boolean(policy.enabled);
  timeline.retentionDays.value = policy.retention_days;
  timeline.budgetMiB.value = policy.budget_bytes / (1024 * 1024);
  el('generate-photo').disabled = providers.length === 0;
  if (!providers.length) say('No image generator is configured.');
  const album = el('photo-album');
  const currentAlbum = album.value;
  album.replaceChildren(new Option('Choose an album', ''), ...albums.map(item =>
    new Option(item.name + ' · ' + item.images, item.id)));
  if (albums.some(item => item.id === currentAlbum)) album.value = currentAlbum;
  const rows = photos.map(photo => {
    const row = formatArticle(photo.prompt, photo.state === 'ready' ? photo.review : photo.state);
    if (photo.state !== 'ready') return row;
    const preview = document.createElement('button');
    preview.type = 'button';
    preview.textContent = photo.review === 'approved' ? 'View photo' : 'Preview for review';
    preview.addEventListener('click', async () => {
      preview.disabled = true;
      try {
        const response = await api(prefix + '/' + photo.id + '/preview', { raw: true });
        const blob = await response.blob();
        if (profile !== selected || panel !== 'photos' || !row.isConnected) return;
        const url = URL.createObjectURL(blob);
        photoUrls.add(url);
        const image = document.createElement('img');
        image.src = url;
        image.alt = photo.prompt;
        row.append(image);
        preview.remove();
        for (const choice of ['approved', 'held']) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.textContent = choice === 'approved' ? 'Approve photo' : 'Hold photo';
          btn.addEventListener('click', async () => {
            if (selected !== profile) return;
            try {
              await api(prefix + '/' + photo.id + '/review', post({ choice }));
              await refreshPanel();
            } catch (error) { say(error.message); }
          });
          row.append(btn);
        }
      } catch (error) {
        preview.disabled = false;
        say(error.message);
      }
    });
    row.append(preview);
    if (photo.review === 'approved') {
      const keep = document.createElement('button');
      keep.type = 'button';
      keep.textContent = 'Keep in album';
      keep.addEventListener('click', () => void (async () => {
        if (selected !== profile) return;
        const chosen = albums.find(item => item.id === album.value);
        const item = await api(prefix + '/' + photo.id + '/album', post({ album: chosen?.name ?? 'Favorites' }));
        if (selected === profile) {
          await refreshPanel();
          album.value = item.album;
          await showAlbum();
          say('Photo kept in ' + (chosen?.name ?? 'Favorites') + '.');
        }
      })().catch(error => say(error.message)));
      row.append(keep);
    }
    return row;
  });
  gallery.replaceChildren(...rows);
  await showAlbum();
}

handle('refresh-photos', 'click', refreshPanel);
handle('photo-generate', 'submit', async e => {
  const selected = profile;
  const { provider, prompt } = e.target.elements;
  el('generate-photo').disabled = true;
  try {
    await api('/profiles/' + selected + '/photos', post({
      key: crypto.randomUUID(), provider: provider.value, prompt: prompt.value,
    }));
    if (selected !== profile) return;
    prompt.value = '';
    await refreshPanel();
  } finally { el('generate-photo').disabled = false; }
});

function clearPlayback() {
  const audio = el('speech-playback');
  audio.pause();
  audio.removeAttribute('src');
  audio.hidden = true;
  if (playbackUrl) URL.revokeObjectURL(playbackUrl);
  playbackUrl = null;
}

function clearAudio() {
  ++listening;
  if (recording) {
    const old = recording;
    recording = undefined;
    clearTimeout(old.timeout);
    if (old.recorder.state !== 'inactive') old.recorder.stop();
    old.stream.getTracks().forEach(track => track.stop());
  }
  el('stop-voice').hidden = true;
  el('record-voice').disabled = false;
  clearPlayback();
}

async function playReply(owner, target, text) {
  if (owner !== profile || target !== conversation) return;
  const revision = ++listening;
  clearPlayback();
  const response = await api('/profiles/' + owner + '/speech/speak', { ...post({ text: Array.from(text).slice(0, 1000).join('') }), raw: true });
  const blob = await response.blob();
  if (owner !== profile || target !== conversation || listening !== revision) return;
  playbackUrl = URL.createObjectURL(blob);
  const audio = el('speech-playback');
  audio.src = playbackUrl;
  audio.hidden = false;
  await audio.play().catch(() => say('Use the audio player to start playback.'));
}

handle('record-voice', 'click', async () => {
  if (recording || !speech.transcribe || !conversation) return;
  const owner = profile;
  const target = conversation;
  const view = revision;
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  if (owner !== profile || target !== conversation || view !== revision || panel !== 'chat') {
    stream.getTracks().forEach(track => track.stop());
    return;
  }
  let recorder;
  try { recorder = new MediaRecorder(stream); }
  catch (error) { stream.getTracks().forEach(track => track.stop()); throw error; }
  const capture = { recorder, stream, chunks: [] };
  recording = capture;
  el('record-voice').disabled = true;
  el('stop-voice').hidden = false;
  recorder.ondataavailable = ({ data }) => { if (data.size) capture.chunks.push(data); };
  recorder.onstop = async () => {
    clearTimeout(capture.timeout);
    stream.getTracks().forEach(track => track.stop());
    if (recording !== capture) return;
    recording = undefined;
    el('stop-voice').hidden = true;
    el('record-voice').disabled = false;
    const audio = new Blob(capture.chunks, { type: recorder.mimeType });
    try {
      say('Transcribing…');
      const { text } = await api('/profiles/' + owner + '/speech/transcribe', {
        method: 'POST', headers: { 'Content-Type': audio.type }, body: audio,
      });
      if (owner !== profile || target !== conversation || view !== revision || panel !== 'chat') return;
      const input = el('chat').elements.text;
      input.value = input.value ? input.value + '\n' + text : text;
      input.focus();
      say('Review the transcript before sending.');
    } catch (error) { if (owner === profile && view === revision) say(error.message); }
  };
  recorder.onerror = () => { clearAudio(); say('Audio recording failed.'); };
  try { recorder.start(); }
  catch (error) { clearAudio(); throw error; }
  capture.timeout = setTimeout(() => { if (recorder.state === 'recording') recorder.stop(); }, 60000);
});
handle('stop-voice', 'click', async () => {
  if (recording?.recorder.state === 'recording') recording.recorder.stop();
});

handle('wardrobe-item', 'submit', async e => {
  const selected = profile;
  const item = Object.fromEntries(new FormData(e.target));
  await api('/profiles/' + selected + '/wardrobe', post(item));
  if (profile !== selected) return;
  e.target.reset();
  await refreshPanel();
});
handle('photo-timeline', 'submit', async e => {
  const selected = profile;
  const { enabled, provider, retentionDays, budgetMiB } = e.target.elements;
  await api('/profiles/' + selected + '/photo-timeline', post({
    enabled: enabled.checked, provider: provider.value,
    retentionDays: retentionDays.valueAsNumber, budgetMiB: budgetMiB.valueAsNumber,
  }));
  if (selected === profile) say('Timeline policy saved. Configure the Timeline photos and Timeline cleanup jobs in Jobs.');
});

function clockTime(minutes) {
  return [Math.floor(minutes / 60), minutes % 60].map(n => String(n).padStart(2, '0')).join(':');
}
handle('outreach-settings', 'submit', async e => {
  const selected = profile;
  const { enabled, cap, zone, quietStart, quietEnd, adaptive } = e.target.elements;
  await api('/profiles/' + selected + '/outreach', post({
    enabled: enabled.checked, cap: cap.valueAsNumber, zone: zone.value,
    quietStart: quietStart.value, quietEnd: quietEnd.value, adaptive: adaptive.checked,
  }));
  if (selected === profile) say('Outreach settings saved.');
});

handle('sensor-settings', 'submit', async e => {
  const selected = profile;
  const { daylight, contact, weather, sleep, location, latitude } = e.target.elements;
  await api('/profiles/' + selected + '/sensors', post({
    daylight: daylight.checked, contact: contact.checked, weather: weather.checked, sleep: sleep.checked,
    location: location.value, latitude: latitude.value === '' ? null : latitude.valueAsNumber,
  }));
  if (selected === profile) await refreshPanel();
});

let relationshipEvents = [];

function displayRelationship(relationship) {
  const form = el('relationship-settings').elements;
  for (const name of ['temperament', 'pace', 'frame']) form[name].value = relationship.policy[name];
  form.connectionHours.value = relationship.policy.connection_hours;
  const latest = relationship.meters[0];
  el('relationship-meters').replaceChildren();
  if (latest) {
    const values = Object.entries(latest.data.values)
      .map(([key, value]) => key + ' ' + Math.round(key === 'closeness' ? value : value * 100) + '%');
    el('relationship-meters').append(formatArticle(latest.data.stage + ' · ' + latest.day, values.join(' · ')));
  }
  relationshipEvents = relationship.events;
  el('relationship-events').replaceChildren(...relationshipEvents.map(event =>
    formatArticle(event.topic + ' · ' + event.kind, event.note)));
  el('relationship-absences').replaceChildren(...relationship.absences.map(row =>
    formatArticle(row.reason, new Date(row.starts).toLocaleString() + ' – ' + new Date(row.ends).toLocaleString())));
  updateRelationshipRelated();
}

function updateRelationshipRelated() {
  const { kind, related } = el('relationship-event').elements;
  const hasRelated = kind.value === 'repair' || kind.value === 'correction';
  el('relationship-related').hidden = !hasRelated;
  related.required = hasRelated;
  const options = relationshipEvents.filter(row => kind.value === 'repair' ? row.kind === 'rupture' : row.kind !== 'correction');
  related.replaceChildren(new Option('Choose an experience', ''),
    ...options.map(row => new Option(row.topic + ' · ' + new Date(row.created).toLocaleString(), row.id)));
}

handle('relationship-event', 'change', e => {
  if (e.target.name === 'kind') updateRelationshipRelated();
});
handle('relationship-settings', 'submit', async e => {
  const { temperament, pace, frame, connectionHours } = e.target.elements;
  await api('/profiles/' + profile + '/relationship', post({
    temperament: temperament.value, pace: pace.value, frame: frame.value, connectionHours: connectionHours.valueAsNumber,
  }));
  say('Relationship settings saved.');
});
handle('relationship-event', 'submit', async e => {
  const selected = profile;
  const { kind, topic, note, strength, related } = e.target.elements;
  await api('/profiles/' + selected + '/relationship/events', post({
    kind: kind.value, topic: topic.value, note: note.value, strength: strength.valueAsNumber,
    related: related.required ? related.value : null,
  }));
  if (selected === profile) { e.target.reset(); await refreshPanel(); }
});
handle('relationship-absence', 'submit', async e => {
  const selected = profile;
  const { starts, ends, reason } = e.target.elements;
  await api('/profiles/' + selected + '/relationship/absences', post({
    starts: new Date(starts.value).toISOString(), ends: new Date(ends.value).toISOString(), reason: reason.value,
  }));
  if (selected === profile) { e.target.reset(); await refreshPanel(); }
});

function displayWork(selected, work, notes) {
  el('work-request').elements.paths.replaceChildren(...notes.map(path => new Option(path, path)));
  el('work-missions').replaceChildren(...work.missions.map(mission => {
    const body = mission.result ? mission.result.answer + '\n' + mission.result.sources.map(source => source.path).join(', ')
      : mission.detail ?? mission.paths.join(', ');
    const row = formatArticle(mission.question + ' · ' + mission.state, body);
    if (mission.state === 'pending') {
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.textContent = 'Cancel mission';
      cancel.addEventListener('click', () => void (async () => {
        await api('/profiles/' + selected + '/work/' + mission.id, { method: 'DELETE' });
        if (selected === profile) await refreshPanel();
      })().catch(error => say(error.message)));
      row.append(cancel);
    }
    return row;
  }));
  el('work-activities').replaceChildren(...work.activities.map(row => formatArticle(row.title + ' · ' + row.basis, row.detail)));
}

handle('work-request', 'submit', async e => {
  const selected = profile;
  const { question, paths } = e.target.elements;
  await api('/profiles/' + selected + '/work', post({
    key: crypto.randomUUID(), question: question.value,
    paths: Array.from(paths.selectedOptions, option => option.value),
  }));
  if (selected === profile) { e.target.reset(); await refreshPanel(); }
});
handle('archive-month', 'change', async e => {
  const selected = profile;
  const month = e.target.value;
  el('archive-entries').replaceChildren();
  if (!month) return;
  const rows = await api('/profiles/' + selected + '/archive?month=' + encodeURIComponent(month));
  if (selected !== profile || panel !== 'journal' || e.target.value !== month) return;
  el('archive-entries').replaceChildren(
    ...rows.journal.map(row => formatArticle(row.day, row.content)),
    ...rows.activities.map(row => formatArticle(row.title, row.detail)),
  );
});

handle('model-settings', 'submit', async e => {
  const selected = profile;
  const { chat, background, private: privateChoice } = e.target.elements;
  const preferences = await api('/profiles/' + selected + '/model-settings', post({
    chat: chat.value, background: background.value, private: privateChoice.value || null,
  }));
  if (selected === profile) {
    showImageInput(Boolean(preferences.plans.find(row => row.id === preferences.selected.chat)?.images));
    say('Model choices saved.');
  }
});

handle('job-defaults', 'submit', async e => {
  const selected = profile;
  const { zone, background } = e.target.elements;
  const rows = await api('/profiles/' + selected + '/jobs/defaults', post({ zone: zone.value, background: background.checked }));
  if (selected === profile) {
    await refreshPanel();
    say(rows.length ? 'Added ' + rows.length + ' scheduled routines.' : 'The default routines are already present.');
  }
});

handle('open-loop', 'submit', async e => {
  const selected = profile;
  const { title, detail, gentleUse, due } = e.target.elements;
  await api('/profiles/' + selected + '/loops', post({
    key: crypto.randomUUID(), title: title.value, detail: detail.value, gentleUse: gentleUse.value,
    due: due.value ? new Date(due.value).toISOString() : null,
  }));
  if (selected === profile) { e.target.reset(); await refreshPanel(); }
});

function vaultResult(path, content) {
  const row = formatArticle(path, content);
  const open = document.createElement('button');
  open.type = 'button';
  open.textContent = 'Open note';
  open.addEventListener('click', () => void readVault(path).catch(error => say(error.message)));
  row.append(open);
  return row;
}
handle('vault-search', 'submit', async e => {
  const selected = profile;
  const field = e.target.elements.query;
  const query = field.value;
  const result = await api('/profiles/' + selected + '/vault/search?q=' + encodeURIComponent(query));
  if (selected !== profile || panel !== 'vault' || field.value !== query) return;
  el('vault-search-results').replaceChildren(...result.matches.map(row => vaultResult(row.path, row.excerpt)));
  say(result.limited ? 'Search results are limited.' : result.matches.length ? '' : 'No matching notes.');
});
handle('vault-related', 'click', async () => {
  const selected = profile;
  const address = el('vault-form').elements.notePath.value;
  const result = await api('/profiles/' + selected + '/vault/backlinks?path=' + encodeURIComponent(address));
  if (selected !== profile || panel !== 'vault' || el('vault-form').elements.notePath.value !== address) return;
  el('vault-backlinks').replaceChildren(
    ...result.linked.map(row => vaultResult(row.path, (row.embed ? 'Embed · ' : 'Link · ') + row.label)),
    ...result.ambiguous.map(row => vaultResult(row.path, 'Ambiguous link · ' + row.candidates.join(', '))),
    ...result.unlinked.map(row => vaultResult(row.path, 'Mention · ' + row.excerpt)),
  );
  say(result.limited ? 'Backlink results are limited.' : result.linked.length + result.ambiguous.length + result.unlinked.length ? '' : 'No referenced notes.');
});

function showPrivateCandidates(rows) {
  privateCandidates = rows;
  const form = el('private-keep');
  form.hidden = !rows.length;
  form.elements.line.replaceChildren(new Option('Choose a line', ''), ...rows.map((entry, index) =>
    new Option((entry.speaker === 'owner' ? 'You: ' : 'Companion: ') + entry.line, String(index))));
}
function displayKeptLines(selected, rows) {
  el('private-kept').replaceChildren(...rows.map(entry => {
    const row = formatArticle(new Date(entry.kept).toLocaleString(), entry.line);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = 'Remove kept line';
    remove.addEventListener('click', () => void (async () => {
      await api('/profiles/' + selected + '/private/' + entry.stretch + '/keep', { method: 'DELETE' });
      if (profile === selected) await refreshPanel();
    })().catch(error => say(error.message)));
    row.append(remove);
    return row;
  }));
}
handle('private-keep', 'submit', async e => {
  const selected = profile;
  const id = privateSession?.id;
  const line = privateCandidates[e.target.elements.line.value];
  if (!id || !line) return;
  await api('/profiles/' + selected + '/private/' + id + '/keep', post(line));
  if (selected === profile && privateSession?.id === id) {
    showPrivateCandidates([]);
    await refreshPanel();
  }
});

function clearAlbumPreviews() {
  for (const url of albumUrls) URL.revokeObjectURL(url);
  albumUrls.clear();
}

async function showAlbum() {
  clearAlbumPreviews();
  const selected = profile;
  const id = el('photo-album').value;
  const gallery = el('album-images');
  gallery.replaceChildren();
  el('album-upload').hidden = !id;
  if (!id || !selected) return;
  const target = '/profiles/' + selected + '/albums/' + id;
  const rows = await api(target);
  if (selected !== profile || panel !== 'photos' || id !== el('photo-album').value) return;
  for (const item of rows) {
    const row = formatArticle(item.label, new Date(item.created).toLocaleString());
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'View image';
    button.addEventListener('click', () => void (async () => {
      button.disabled = true;
      const response = await api(target + '/' + item.id, { raw: true });
      const blob = await response.blob();
      if (selected !== profile || !row.isConnected || panel !== 'photos') return;
      const url = URL.createObjectURL(blob);
      albumUrls.add(url);
      const image = document.createElement('img');
      image.src = url;
      image.alt = item.label;
      button.replaceWith(image);
    })().catch(error => { button.disabled = false; say(error.message); }));
    row.append(button);
    gallery.append(row);
  }
}

handle('photo-album', 'change', showAlbum);
handle('album-create', 'submit', async e => {
  const selected = profile;
  const album = await api('/profiles/' + selected + '/albums', post({ name: e.target.elements.name.value }));
  if (selected !== profile) return;
  e.target.reset();
  await refreshPanel();
  el('photo-album').value = album.id;
  await showAlbum();
});
handle('album-upload', 'submit', async e => {
  const selected = profile;
  const id = el('photo-album').value;
  const file = e.target.elements.photo.files[0];
  if (!id || !file) return;
  await api('/profiles/' + selected + '/albums/' + id + '/upload?name=' + encodeURIComponent(file.name), {
    method: 'POST', headers: { 'Content-Type': file.type, 'Idempotency-Key': crypto.randomUUID() }, body: file,
  });
  if (selected === profile) { e.target.reset(); await refreshPanel(); }
});

handle('presence-update', 'submit', async e => {
  const selected = profile;
  const { phase, scope, activity, location, mood, outfit, people, durationMinutes } = e.target.elements;
  await api('/profiles/' + selected + '/presence', post({
    key: crypto.randomUUID(), previous: currentEpisode?.id ?? null,
    phase: phase.value, scope: scope.value, activity: activity.value, location: location.value, mood: mood.value,
    outfit: Array.from(outfit.selectedOptions, row => row.value),
    people: Array.from(people.selectedOptions, row => row.value),
    durationMinutes: durationMinutes.value === '' ? null : durationMinutes.valueAsNumber,
  }));
  if (selected === profile) await refreshPanel();
});

handle('transcript-search', 'submit', async e => {
  const selected = profile;
  const field = e.target.elements.query;
  const query = field.value;
  const rows = await api('/profiles/' + selected + '/history/recall?query=' + encodeURIComponent(query));
  if (selected !== profile || panel !== 'memory' || field.value !== query) return;
  el('transcript-results').replaceChildren(...rows.map(row =>
    formatArticle(new Date(row.created).toLocaleString(), row.quote)));
  say(rows.length ? '' : 'No matching owner messages.');
});

function displayProjects(selected, projects, notes) {
  el('project-start').elements.paths.replaceChildren(...notes.map(path => new Option(path, path)));
  const list = el('project-list');
  list.replaceChildren();
  for (const project of projects) {
    const path = '/profiles/' + selected + '/projects/' + project.id;
    const row = formatArticle(project.title + ' · ' + project.status,
      [project.premise, project.next_action, project.obstacle].filter(Boolean).join(' · '));
    const show = document.createElement('button');
    show.type = 'button';
    show.textContent = 'Show progress';
    const history = document.createElement('div');
    show.addEventListener('click', () => void (async () => {
      const events = await api(path);
      if (profile !== selected || !row.isConnected) return;
      history.replaceChildren(...events.map(({ day, details }) =>
        formatArticle(day + (details.basis ? ' · ' + details.basis : ''),
          [details.result, details.obstacle, ...(details.evidence ?? []).map(item => item.path), ...(details.notes ?? []).map(item => item.path)].filter(Boolean).join(' · '))));
      if (!events.length) say('No progress recorded yet.');
    })().catch(error => say(error.message)));
    row.append(show, history);
    if (project.status === 'open') {
      const form = document.createElement('form');
      const status = document.createElement('select');
      status.setAttribute('aria-label', 'Project outcome');
      status.append(new Option('Resolved', 'resolved'), new Option('Dropped', 'dropped'));
      const result = document.createElement('input');
      result.setAttribute('aria-label', 'Outcome note');
      result.placeholder = 'Outcome note';
      result.maxLength = 300;
      result.required = true;
      const submit = document.createElement('button');
      submit.textContent = 'End project';
      form.append(status, result, submit);
      form.addEventListener('submit', event => {
        event.preventDefault();
        void (async () => {
          await api(path + '/end', post({ key: crypto.randomUUID(), revision: project.revision, status: status.value, result: result.value }));
          if (selected === profile) await refreshPanel();
        })().catch(error => say(error.message));
      });
      row.append(form);
      if (project.notes.length) {
        const approve = document.createElement('button');
        approve.type = 'button';
        approve.textContent = 'Approve current versions of project notes';
        approve.addEventListener('click', () => void (async () => {
          await api(path + '/sources', post({ key: crypto.randomUUID(), revision: project.revision }));
          if (selected === profile) await refreshPanel();
        })().catch(error => say(error.message)));
        row.append(approve);
      }
    }
    list.append(row);
  }
}
handle('project-start', 'submit', async e => {
  const selected = profile;
  const { title, category, premise, weeks, nextAction, paths } = e.target.elements;
  await api('/profiles/' + selected + '/projects', post({
    key: crypto.randomUUID(), title: title.value, category: category.value, premise: premise.value,
    weeks: weeks.valueAsNumber, nextAction: nextAction.value,
    paths: Array.from(paths.selectedOptions, row => row.value),
  }));
  if (selected === profile) { e.target.reset(); await refreshPanel(); }
});

function displayCalendar(selected, calendar) {
  el('calendar-range').elements.day.value = calendar.days[0].day;
  const days = el('calendar-days');
  days.replaceChildren(...calendar.days.map(({ day, commitments }) =>
    formatArticle(day + ' · ' + calendar.zone,
      commitments.length ? commitments.map(item =>
        [clockTime(item.start_minute) + '–' + clockTime(item.end_minute), item.activity, item.location,
          item.decision === 'follow' ? 'Attended' : item.decision === 'defer' ? 'Deferred: ' + item.reason : 'Planned']
          .join(' · ')).join('\n') : 'No commitments')));
  const labels = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  el('calendar-anchors').replaceChildren(...calendar.anchors.map(item => {
    const row = formatArticle(item.activity, labels[item.weekday] + ' · ' + clockTime(item.start_minute));
    const end = document.createElement('button');
    end.type = 'button';
    end.textContent = 'End recurrence';
    end.addEventListener('click', () => void (async () => {
      await api('/profiles/' + selected + '/calendar/' + item.id, { method: 'DELETE' });
      if (profile === selected) await refreshPanel();
    })().catch(error => say(error.message)));
    row.append(end);
    return row;
  }));
}
handle('calendar-range', 'submit', refreshPanel);
handle('calendar-add', 'submit', async e => {
  const selected = profile;
  const { weekday, start, end, activity, location } = e.target.elements;
  await api('/profiles/' + selected + '/calendar', post({
    key: crypto.randomUUID(), weekday: Number(weekday.value), start: start.value, end: end.value,
    activity: activity.value, location: location.value,
  }));
  if (selected === profile) { e.target.reset(); await refreshPanel(); }
});

function displayCompany(selected, company) {
  el('cast-list').replaceChildren(...company.map(person => {
    const row = formatArticle(person.name + ' · ' + person.role, person.description +
      (person.lastSeen === null ? '' : ' · Last seen ' + new Date(person.lastSeen).toLocaleDateString()));
    const retire = document.createElement('button');
    retire.type = 'button';
    retire.textContent = 'Retire character';
    retire.addEventListener('click', () => void (async () => {
      await api('/profiles/' + selected + '/cast/' + person.id, { method: 'DELETE' });
      if (profile === selected) await refreshPanel();
    })().catch(error => say(error.message)));
    row.append(retire);
    return row;
  }));
}
handle('cast-add', 'submit', async e => {
  const selected = profile;
  const { name, role, description, cadence } = e.target.elements;
  await api('/profiles/' + selected + '/cast', post({ key: crypto.randomUUID(), name: name.value,
    role: role.value, description: description.value, cadence: Number(cadence.value) }));
  if (selected === profile) { e.target.reset(); await refreshPanel(); }
});

let routineModels;
function displayRoutineModels(settings) {
  routineModels = settings;
  const { kind } = el('routine-model').elements;
  const previous = kind.value;
  const labels = new Map(Array.from(el('job-form').elements.kind.options, option => [option.value, option.text]));
  kind.replaceChildren(...settings.jobs.map(row => new Option(labels.get(row.kind) ?? row.kind, row.kind)));
  if (settings.jobs.some(row => row.kind === previous)) kind.value = previous;
  showRoutineModel();
}
function showRoutineModel() {
  const { kind, plan } = el('routine-model').elements;
  const selected = routineModels.jobs.find(row => row.kind === kind.value)?.plan;
  plan.replaceChildren(new Option('Use background model', ''), ...routineModels.plans.map(row =>
    new Option(row.id + ' · ' + row.model, row.id)));
  if (selected && !routineModels.plans.some(row => row.id === selected)) {
    plan.append(new Option(selected + ' · unavailable', selected));
  }
  plan.value = selected ?? '';
}
handle('routine-model', 'change', async e => { if (e.target.name === 'kind') showRoutineModel(); });
handle('routine-model', 'submit', async e => {
  const selected = profile;
  const { kind, plan } = e.target.elements;
  await api('/profiles/' + selected + '/model-settings/' + kind.value, post({ plan: plan.value || null }));
  if (selected === profile) {
    await refreshPanel();
    say('Routine model saved.');
  }
});

function displayPerspectives(selected, rows) {
  const target = '/profiles/' + selected + '/perspectives';
  for (const perspective of rows) {
    const status = perspective.change === 'withdraw' ? 'withdrawn' :
      perspective.supported ? perspective.uncertainty : 'evidence withdrawn';
    const row = formatArticle(perspective.subject + ' · ' + status, perspective.position);
    const show = document.createElement('button');
    show.type = 'button';
    show.textContent = 'Show perspective history';
    const history = document.createElement('div');
    show.addEventListener('click', () => void (async () => {
      const revisions = await api(target + '/' + perspective.id);
      if (profile !== selected || !row.isConnected) return;
      history.replaceChildren(...revisions.map(revision => {
        const part = formatArticle(revision.change + ' · ' + new Date(revision.created).toLocaleDateString(),
          [revision.position, revision.body, revision.reason, ...revision.reasons].filter(Boolean).join(' · '));
        for (const encounter of revision.encounters) {
          const item = formatArticle((encounter.kind === 'human_words' ? 'Owner words' : 'Fictional episode') + ' · ' + encounter.support,
            encounter.excerpt);
          const form = document.createElement('form');
          const reason = document.createElement('input');
          reason.required = true;
          reason.maxLength = 300;
          reason.placeholder = 'Why this evidence changed';
          reason.setAttribute('aria-label', 'Support reason');
          const update = document.createElement('button');
          update.textContent = encounter.support === 'available' ? 'Mark evidence corrected' : 'Restore evidence';
          form.append(reason, update);
          form.addEventListener('submit', event => {
            event.preventDefault();
            void (async () => {
              await api(target + '/' + encounter.id + '/support', post({
                status: encounter.support === 'available' ? 'corrected' : 'available', reason: reason.value,
              }));
              if (profile === selected) await refreshPanel();
            })().catch(error => say(error.message));
          });
          item.append(form);
          part.append(item);
        }
        return part;
      }));
    })().catch(error => say(error.message)));
    row.append(show, history);
    el('companion-perspectives').append(row);
  }
}

function displayInvestigations(selected, investigations, notes, perspectives) {
  const creator = el('investigation-start').elements;
  creator.paths.replaceChildren(...notes.map(path => new Option(path, path)));
  creator.perspectives.replaceChildren(...perspectives.filter(row => row.change !== 'withdraw').map(row => new Option(row.subject, row.id)));
  const list = el('investigation-list');
  list.replaceChildren();
  for (const item of investigations) {
    const row = formatArticle(item.question + ' · ' + item.status, [item.mode, item.next_step, item.obstacle].filter(Boolean).join(' · '));
    const path = '/profiles/' + selected + '/investigations/' + item.id;
    const history = document.createElement('div');
    const show = document.createElement('button');
    show.type = 'button';
    show.textContent = 'Show investigation history';
    show.addEventListener('click', () => void (async () => {
      const events = await api(path);
      if (profile !== selected || !row.isConnected) return;
      history.replaceChildren(...events.map(({ day, data }) => {
        const card = formatArticle(day + ' · ' + data.status,
          [data.result, data.obstacle, ...(data.evidence ?? []).map(note => typeof note === 'string' ? 'Owner message ' + note : note.path)].filter(Boolean).join(' · '));
        if (data.artifact) {
          const preview = document.createElement('pre');
          preview.textContent = data.artifact.content;
          const download = document.createElement('button');
          download.type = 'button';
          download.textContent = 'Download ' + data.artifact.title;
          download.addEventListener('click', () => {
            const url = URL.createObjectURL(new Blob([data.artifact.content], { type: 'text/markdown;charset=utf-8' }));
            const link = document.createElement('a');
            link.href = url;
            link.download = 'investigation.md';
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          });
          card.append(preview, download);
        }
        return card;
      }));
    })().catch(error => say(error.message)));
    row.append(show, history);
    if (['open', 'paused', 'blocked'].includes(item.status)) {
      const form = document.createElement('form');
      const status = document.createElement('select');
      status.setAttribute('aria-label', 'Investigation status');
      for (const state of ['open', 'paused', 'blocked', 'resolved', 'dropped']) status.append(new Option(state, state, false, state === item.status));
      const result = document.createElement('input');
      result.setAttribute('aria-label', 'Investigation result or obstacle');
      result.placeholder = 'Result or obstacle';
      result.maxLength = 600;
      const update = document.createElement('button');
      update.textContent = 'Update investigation';
      form.append(status, result, update);
      form.addEventListener('submit', event => {
        event.preventDefault();
        void (async () => {
          await api(path, post({ key: crypto.randomUUID(), revision: item.revision, status: status.value,
            [status.value === 'blocked' ? 'obstacle' : 'result']: result.value }));
          if (selected === profile) await refreshPanel();
        })().catch(error => say(error.message));
      });
      row.append(form);
      if (item.notes.length) {
        const approve = document.createElement('button');
        approve.type = 'button';
        approve.textContent = 'Approve current investigation notes';
        approve.addEventListener('click', () => void (async () => {
          await api(path, post({ key: crypto.randomUUID(), revision: item.revision, status: 'open', paths: item.notes.map(note => note.path) }));
          if (selected === profile) await refreshPanel();
        })().catch(error => say(error.message)));
        row.append(approve);
      }
    }
    list.append(row);
  }
}
handle('investigation-start', 'submit', async e => {
  const selected = profile;
  const { question, mode, reason, nextStep, due, paths, perspectives } = e.target.elements;
  await api('/profiles/' + selected + '/investigations', post({
    key: crypto.randomUUID(), question: question.value, mode: mode.value, reason: reason.value, nextStep: nextStep.value,
    due: due.value ? new Date(due.value).getTime() : null,
    paths: Array.from(paths.selectedOptions, row => row.value),
    perspectives: Array.from(perspectives.selectedOptions, row => row.value),
  }));
  if (selected === profile) { e.target.reset(); await refreshPanel(); }
});

handle('sleep-report', 'submit', async e => {
  const selected = profile;
  const { state, since, sleptMinutes } = e.target.elements;
  await api('/profiles/' + selected + '/sensors/sleep', post({ asleep: state.value === 'asleep',
    since: new Date(since.value).getTime(), sleptMinutes: sleptMinutes.value === '' ? null : sleptMinutes.valueAsNumber }));
  if (selected === profile) {
    await refreshPanel();
    say('Sleep report recorded.');
  }
});

function displayRecallDrill(recall) {
  const box = el('recall-drill');
  if (!recall) { box.textContent = ''; return; }
  const lines = recall.sampled
    ? (recall.sampled - recall.misses.length) + ' of ' + recall.sampled + ' sampled messages found'
    : 'No eligible older messages yet';
  box.textContent = new Date(recall.checked).toLocaleDateString() + ' · ' + lines;
}
handle('run-recall-drill', 'click', async () => {
  const selected = profile;
  const result = await api('/profiles/' + selected + '/health/recall-drill', post({}));
  if (selected === profile && panel === 'jobs') displayRecallDrill(result);
});
