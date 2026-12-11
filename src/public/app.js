const el = id => document.getElementById(id);
let token = '';
let profile = '';
let conversation = '';
let current = null;
let revision = 0;
const finalStates = new Set(['completed', 'cancelled', 'failed', 'interrupted']);

async function api(path, init = {}) {
  const headers = { Authorization: 'Bearer ' + token };
  if (init.body) headers['Content-Type'] = 'application/json';
  const response = await fetch('/api' + path, { ...init, headers });
  if (!response.ok) throw new Error((await response.json()).error);
  if (path.includes('/events')) return response;
  return response.json();
}

function say(text) { el('status').textContent = text; }
function render(speaker, content) {
  const article = document.createElement('article');
  article.dataset.speaker = speaker;
  const name = document.createElement('strong');
  name.textContent = speaker === 'owner' ? 'You' : el('profiles').selectedOptions[0]?.textContent || 'Companion';
  const body = document.createElement('p');
  body.textContent = content;
  article.append(name, body);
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

async function openProfile() {
  profile = el('profiles').value;
  conversation = '';
  ++revision;
  el('messages').replaceChildren();
  el('chat').hidden = true;
  el('new').disabled = !profile;
  if (!profile) { options('conversations', [], 'place'); return; }
  const id = profile;
  const rows = await api(path() + '/conversations');
  if (profile !== id) return;
  options('conversations', rows, 'place');
  await openConversation();
}

async function openConversation() {
  const view = ++revision;
  conversation = el('conversations').value;
  el('chat').hidden = !conversation;
  el('send').disabled = Boolean(current && current.conversation === conversation);
  el('cancel').disabled = !el('send').disabled;
  el('messages').replaceChildren();
  if (!conversation) return;
  const messages = await api(path() + '/conversations/' + conversation + '/messages');
  if (view === revision) messages.forEach(row => render(row.speaker, row.content));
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
        if (finalStates.has(fields.event) && active.view === revision) {
          say(JSON.parse(fields.data).error || (fields.event === 'completed' ? '' : fields.event));
        }
      }
    }
  } finally { reader.releaseLock(); }
}

function handle(id, event, fn) {
  el(id).addEventListener(event, e => {
    e.preventDefault();
    void fn(e).catch(error => say(error.message));
  });
}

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
  const active = { profile, conversation, view: revision, cursor: 0 };
  current = active;
  el('send').disabled = true;
  say('Waiting for reply…');
  try {
    active.operation = await api(path() + '/conversations/' + conversation + '/turns',
      post({ key: crypto.randomUUID(), text: message }));
    if (active.view === revision) {
      input.value = '';
      render('owner', message);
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
    current = null;
    el('send').disabled = false;
    el('cancel').disabled = true;
    if (active.view === revision && active.operation) await openConversation();
  }
});
handle('cancel', 'click', async () => {
  if (current?.operation) await api('/profiles/' + current.profile + '/operations/' + current.operation.id + '/cancel', { method: 'POST' });
});
