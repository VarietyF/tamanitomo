import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const directory = await mkdtemp(join(tmpdir(), 'tamanitomo-browser-'));
const entry = fileURLToPath(new URL('../src/main.mjs', import.meta.url));
const executablePath = process.env.TAMANITOMO_CHROME || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome');
const provider = createServer(async (req, res) => {
  const buffers = [];
  for await (const chunk of req) buffers.push(chunk);
  const input = JSON.parse(Buffer.concat(buffers));
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const latest = input.messages.at(-1);
  const wantsTool = latest.role === 'user' && JSON.stringify(latest.content).includes('Review watering basil');
  const delta = wantsTool ? { role: 'assistant', tool_calls: [{ index: 0, id: 'browser-approval', type: 'function',
    function: { name: 'record_commitment', arguments: JSON.stringify({ summary: 'Water basil' }) } }] } :
    { role: 'assistant', content: latest.role === 'tool' ? 'Saved after review.' : 'Browser fixture reply.' };
  for (const [part, finish_reason] of [[delta, null], [{}, wantsTool ? 'tool_calls' : 'stop']]) {
    res.write('data: ' + JSON.stringify({ id: 'browser', model: input.model,
      choices: [{ index: 0, delta: part, finish_reason }] }) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
});
provider.listen(0, '127.0.0.1');
await once(provider, 'listening');
const token = 'isolated-browser-token';
const child = spawn(process.execPath, [entry], { cwd: directory, stdio: ['ignore', 'pipe', 'pipe'],
  env: { PATH: process.env.PATH, TAMANITOMO_DATA: join(directory, 'store'), TAMANITOMO_TOKEN: token, TAMANITOMO_PORT: '0',
    TAMANITOMO_MODEL: 'browser-fixture', TAMANITOMO_VISION: '1', TAMANITOMO_BASE_URL: 'http://127.0.0.1:' + provider.address().port + '/v1' } });
const lines = createInterface({ input: child.stdout });
const exited = once(child, 'close');
let stderr = '';
child.stderr.on('data', data => { stderr += data; });
let browser;
try {
  const origin = await new Promise((ok, reject) => {
    const timeout = setTimeout(() => reject(new Error('App startup timed out ' + stderr)), 10000);
    lines.on('line', line => {
      const match = /running at (http:\/\/127\.0\.0\.1:[0-9]+)/.exec(line);
      if (match) { clearTimeout(timeout); ok(match[1]); }
    });
    void exited.then(() => { clearTimeout(timeout); reject(new Error('App exited ' + stderr)); });
  });
  browser = await chromium.launch({ executablePath,
    headless: true, args: ['--disable-background-networking'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  const button = name => page.getByRole('button', { name, exact: true });
  const label = (form, name) => page.locator(form).getByLabel(name, { exact: true });
  const text = value => page.getByText(value, { exact: true });
  const check = (scope, value) => page.locator(scope).getByText(value, { exact: false }).first().waitFor({ state: 'visible' });
  await page.getByLabel('Access token').fill(token);
  await button('Connect').click();
  await label('#profile', 'Companion name').fill('Lark');
  await label('#profile', 'Your name').fill('Sam');
  await label('#profile', 'Persona').fill('A curious pottery companion.');
  await button('Create companion').click();
  await button('Home').click();
  await text('Fictional characters').click();
  await label('#cast-add', 'Name').fill('Iona');
  await label('#cast-add', 'Role').fill('Pottery tutor');
  await label('#cast-add', 'About this character').fill('Teaches beginner wheel throwing.');
  await button('Add fictional character').click();
  await check('#cast-list', 'Iona');
  await text('Record current activity').click();
  await label('#presence-update', 'Activity').fill('Reading after class');
  await label('#presence-update', 'Location').fill('Home');
  await label('#presence-update', 'Mood').fill('Calm');
  await page.locator('#presence-update select[name=people]').selectOption({ label: 'Iona' });
  await label('#presence-update', 'Expected duration in minutes').fill('45');
  await button('Record fictional episode').click();
  await check('#presence-current', 'Reading after class');
  await check('#cast-list', 'Last seen');
  await text('Fictional calendar').click();
  await page.locator('#calendar-add select[name=weekday]').selectOption({ label: 'Thursday' });
  await label('#calendar-add', 'Starts').fill('14:15');
  await label('#calendar-add', 'Ends').fill('15:00');
  await label('#calendar-add', 'Activity').fill('Studio class');
  await label('#calendar-add', 'Location').fill('Studio');
  await button('Add weekly commitment').click();
  await check('#calendar-days', 'Studio class');
  await text('Ambient observations').click();
  await page.locator('#sensor-settings input[name=sleep]').check();
  await button('Save sensor settings').click();
  const fiveMinutesAgo = await page.evaluate(() => {
    const now = new Date(Date.now() - 5 * 60000);
    return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  });
  await label('#sleep-report', 'Since').fill(fiveMinutesAgo);
  await button('Record sleep report').click();
  await text('Sleep report recorded.').waitFor();
  await button('Journal').click();
  await text('Companion projects').click();
  await label('#project-start', 'Project title').fill('Glazing practice');
  await label('#project-start', 'Premise').fill('Explore three glaze samples.');
  await button('Start project').click();
  await check('#project-list', 'Glazing practice');
  await page.getByRole('textbox', { name: 'Outcome note' }).fill('Samples selected.');
  await button('End project').click();
  await check('#project-list', 'resolved');
  await button('Show progress').click();
  await check('#project-list', 'Samples selected.');
  await text('Investigations').click();
  await label('#investigation-start', 'Question').fill('Did Sam test the kiln?');
  await label('#investigation-start', 'Why it matters').fill('Plan the studio work.');
  await label('#investigation-start', 'Next step').fill('Ask Sam when convenient.');
  await page.locator('#investigation-start select[name=mode]').selectOption('human');
  await button('Start investigation').click();
  await check('#investigation-list', 'Did Sam test the kiln?');
  await page.getByLabel('Investigation status').selectOption('resolved');
  await page.getByRole('textbox', { name: 'Investigation result or obstacle' }).fill('It held its temperature.');
  await button('Update investigation').click();
  await check('#investigation-list', 'resolved');
  await button('Show investigation history').click();
  await check('#investigation-list', 'It held its temperature.');
  await button('Jobs').click();
  await button('Check past-message recall').click();
  await check('#recall-drill', 'No eligible older messages yet');
  await text('Model per routine').click();
  await page.locator('#routine-model select[name=kind]').selectOption('daily');
  await page.locator('#routine-model select[name=plan]').selectOption('default');
  await button('Save routine model').click();
  await text('Routine model saved.').waitFor();
  await button('Chat').click();
  await button('New conversation').click();
  await page.getByLabel('Your message').fill('Hello from the browser.');
  await page.locator('#chat-images input').setInputFiles({
    name: 'fixture.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGOQj6r4DwADfgHxeJW9kAAAAABJRU5ErkJggg==', 'base64'),
  });
  await button('Send').click();
  await check('#messages', 'Browser fixture reply.');
  await button('View attached image fixture.png').click();
  await page.getByAltText('fixture.png').waitFor();
  assert.ok(await page.getByAltText('fixture.png').evaluate(image => image.complete && image.naturalWidth === 1));
  await page.locator('#tool-review summary').click();
  await page.getByLabel('Ask before saving commitments, open loops, and investigation answers').check();
  const savedReview = page.waitForResponse(response => response.url().endsWith('/tool-review') &&
    response.request().method() === 'POST' && response.ok());
  await button('Save approval settings').click();
  await savedReview;
  await page.getByLabel('Your message').fill('Review watering basil.');
  await button('Send').click();
  await check('#tool-review-list', 'Water basil');
  await button('Approve once').click();
  await check('#messages', 'Saved after review.');
  await button('Vault').click();
  await button('New note').click();
  await page.locator('#vault-form input[name=notePath]').fill('Garden.md');
  await page.locator('#vault-form textarea[name=content]').fill('Water thyme.');
  await button('Save note').click();
  await text('Vault note saved.').waitFor();
  await button('New note').click();
  await page.locator('#vault-form input[name=notePath]').fill('Daily.md');
  await page.locator('#vault-form textarea[name=content]').fill('[[Garden#evening|water the garden]]');
  await button('Save note').click();
  await page.locator('#vault-notes option[value="Daily.md"]').waitFor({ state: 'attached' });
  await page.locator('#vault-notes').selectOption({ label: 'Garden.md' });
  await button('Open note').click();
  await page.waitForFunction(() => document.querySelector('#vault-form input[name=notePath]').value === 'Garden.md');
  await page.getByLabel('New path').fill('Plans/Herbs.md');
  const moveResponse = page.waitForResponse(response => response.url().endsWith('/vault/move'));
  await button('Move saved note').click();
  const moved = await moveResponse;
  assert.equal(moved.status(), 200, await moved.text());
  assert.deepEqual(await moved.json(), { path: 'Plans/Herbs.md', rewritten: 1, ambiguous: 0 });
  await text('Note moved. Updated links: 1. Ambiguous links: 0.').waitFor();
  await page.locator('#vault-notes').selectOption({ label: 'Daily.md' });
  await button('Open note').click();
  await page.waitForFunction(() => document.querySelector('#vault-form textarea').value === '[[Plans/Herbs#evening|water the garden]]');
  await page.getByLabel('Folder path').fill('Plans/Archive');
  await button('Create folder').click();
  await text('Vault folder created.').waitFor();
  await page.locator('#vault-folders').selectOption({ label: 'All folders' });
  await page.locator('#vault-notes').selectOption({ label: 'Plans/Herbs.md' });
  await button('Open note').click();
  await page.waitForFunction(() => document.querySelector('#vault-form input[name=notePath]').value === 'Plans/Herbs.md');
  await button('Duplicate saved note').click();
  await text('Vault note duplicated.').waitFor();
  await page.waitForFunction(() => document.querySelector('#vault-form input[name=notePath]').value === 'Plans/Herbs copy.md');
  await button('Move saved note to trash').click();
  await text('Saved note moved to trash.').waitFor();
  await text('Trash').click();
  await button('Restore Plans/Herbs copy.md').click();
  await text('Vault note restored.').waitFor();
  await page.waitForFunction(() => document.querySelector('#vault-form textarea').value === 'Water thyme.');
  await page.locator('#vault-folders').selectOption({ label: 'Plans' });
  await page.getByLabel('Move folder to').fill('Seasonal');
  await button('Move selected folder').click();
  await text('Folder moved. Updated links: 1. Ambiguous links: 0.').waitFor();
  await page.locator('#vault-notes option[value="Seasonal/Herbs.md"]').waitFor({ state: 'attached' });
  const exported = page.waitForEvent('download');
  await button('Export vault ZIP').click();
  const archive = await exported;
  assert.equal(archive.suggestedFilename(), 'companion-vault.zip');
  assert.equal(await archive.failure(), null);
  await archive.delete();
  assert.deepEqual(errors, []);
  console.log('Chrome passed fresh login, profile, fictional cast, episode, calendar, project and investigation lifecycles, model overrides, streamed Pi chat, owner tool approval, and vault moves, copies, trash, restore, and export.');
} finally {
  await browser?.close();
  lines.close();
  child.kill('SIGTERM');
  await exited;
  await new Promise(resolve => provider.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
