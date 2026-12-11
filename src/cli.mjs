import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { exportBackup, restoreBackup, exportWorkspace, restoreWorkspace } from './recovery.mjs';

const [command, ...args] = process.argv.slice(2);
const data = process.env.TAMANITOMO_DATA || 'data';
const origin = process.env.TAMANITOMO_URL || 'http://127.0.0.1:8770';

async function api(path, body) {
  const auth = process.env.TAMANITOMO_TOKEN;
  if (!auth) throw new Error('Set TAMANITOMO_TOKEN to the workspace access token.');
  const res = await fetch(origin + '/api/profiles' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: 'Bearer ' + auth, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
  });
  if (!res.ok) throw new Error((await res.json()).error);
  return res;
}

async function chat(profile, conversation, input) {
  if (!profile || !conversation || !input) throw new Error('Usage: npm run cli -- chat <profile> <conversation> <message>');
  const scope = '/' + encodeURIComponent(profile);
  const turn = await (await api(scope + '/conversations/' + encodeURIComponent(conversation) + '/turns', {
    key: randomUUID(), text: input,
  })).json();
  const url = scope + '/operations/' + turn.id;
  let received = '';
  for await (const partial of (await api(url + '/events')).body.pipeThrough(new TextDecoderStream())) {
    received += partial;
    let at;
    while ((at = received.indexOf('\n\n')) >= 0) {
      const match = /event: delta\ndata: (.+)/.exec(received.slice(0, at));
      if (match) process.stdout.write(JSON.parse(match[1]).text);
      received = received.slice(at + 2);
    }
  }
  process.stdout.write('\n');
  const operation = await (await api(url)).json();
  if (operation.state !== 'completed') throw new Error(operation.error || operation.state);
}

try {
  if (command === 'profiles') console.log(JSON.stringify(await (await api('')).json(), null, 2));
  else if (command === 'chat') await chat(args[0], args[1], args.slice(2).join(' '));
  else if (command === 'backup' && args.length === 1) console.log(await exportBackup(join(data, 'companion.sqlite'), args[0]));
  else if (command === 'restore' && args.length === 2) console.log(await restoreBackup(args[0], args[1]));
  else if (command === 'backup-workspace' && args.length === 1) console.log(await exportWorkspace(data, args[0]));
  else if (command === 'restore-workspace' && args.length === 2) console.log(await restoreWorkspace(args[0], args[1]));
  else throw new Error('Commands: profiles | chat <profile> <conversation> <message> | backup <archive> | restore <archive> <new-sqlite-path> | backup-workspace <archive> | restore-workspace <archive> <parent-directory>');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
