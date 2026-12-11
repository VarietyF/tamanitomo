import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { createVault } from '../src/vault.mjs';
import { Investigations } from '../src/investigations.mjs';
import { WorkWindow } from '../src/work-window.mjs';

test('independent investigation evidence and authored artifacts settle through separate bounded work windows', async () => {
  const root = await mkdtemp(join(tmpdir(), 'investigation-'));
  let now = Date.parse('2026-03-19T13:00:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' }).id;
    const q = store.addProfile({ name: 'Oak', owner: 'Jo', persona: 'Reader' }).id;
    const vault = createVault(root, store);
    const original = await vault.write(p, 'Material.md', { version: null, content: 'Use clay for the prototype.' });
    const cases = new Investigations(store, vault);
    const first = { key: 'research', mode: 'independent', question: 'What material suits a prototype?',
      reason: 'Planning a prototype.', nextStep: 'Read the material note.', paths: ['Material.md'], due: now + 60000 };
    const research = await cases.start(p, first);
    assert.equal((await cases.start(p, first)).id, research.id);
    await assert.rejects(cases.start(q, first), /not found/i);
    const making = await cases.start(p, { ...first, key: 'making', mode: 'making', question: 'Can I draft a prototype?', due: null });
    const human = await cases.start(p, { ...first, key: 'owner', mode: 'human', question: 'Did Sam finish the board?', due: null });
    await assert.rejects(cases.start(p, { ...first, key: 'overflow', question: 'Another question' }), /Three investigations/);
    let intent = 'artifact';
    const work = new WorkWindow(store, { vault, investigations: cases, generate: async request => {
      const items = request.investigations ?? [];
      assert.ok(!items.some(row => row.id === human.id));
      if (intent === 'artifact') {
        assert.ok(!items.some(row => row.id === research.id));
        return { kind: 'investigation', id: making.id, status: 'resolved', basis: 'artifact',
          artifact: { title: 'Clay prototype', content: '# Prototype\nMake two small shapes.' } };
      }
      const item = items.find(row => row.id === research.id);
      if (!item) return { kind: 'rest' };
      const [source] = item.notes;
      if (intent === 'invented') return { kind: 'investigation', id: item.id, status: 'resolved', basis: 'tool_evidence',
        sources: [source.id], result: 'Claimed without reading.' };
      const evidence = await request.readInvestigation(source.id);
      assert.equal(evidence.excerpt, 'Use clay for the prototype.');
      return { kind: 'investigation', id: item.id, status: 'resolved', basis: 'tool_evidence',
        sources: [source.id], result: 'Clay is specified.' };
    } });
    const tick = () => work.window({ profile: p, occurrence: now });
    assert.equal((await tick()).state, 'completed');
    assert.match(cases.history(p, making.id)[0].data.artifact.content, /Make two/);
    intent = 'invented';
    now += 60000;
    await assert.rejects(tick(), /must have been read/);
    assert.deepEqual(cases.history(p, research.id), []);
    intent = 'grounded';
    assert.equal((await tick()).state, 'completed');
    assert.deepEqual(cases.history(p, research.id)[0].data.evidence,
      [{ investigation: research.id, path: 'Material.md', version: original.version }]);
    assert.throws(() => cases.history(q, research.id), /not found/);
    await assert.rejects(cases.update(p, human.id, { key: 'blocked', revision: 0, status: 'blocked' }, 'UTC'), /needs an obstacle/);
    const confirmation = { key: 'owner-answer', revision: 0, status: 'resolved', result: 'I finished it today.' };
    assert.equal(await cases.update(p, human.id, confirmation, 'UTC'), await cases.update(p, human.id, confirmation, 'UTC'));
    assert.equal(cases.history(p, human.id)[0].data.basis, 'owner_report');
    const followup = await cases.start(p, { ...first, key: 'pot', mode: 'human', question: 'Where did I put the ceramic pot?', due: null });
    const conversation = store.addConversation(p, {});
    const { operation } = store.accept(p, conversation.id, { key: 'answer', text: 'Save this answer about the ceramic pot: it is on the shelf.' });
    store.claim(operation.id);
    const context = cases.humanContext(p, 'ceramic pot');
    assert.equal(context[0].id, followup.id);
    assert.throws(() => cases.answerFromTurn(operation.id, 'tool', { id: followup.id, quote: 'fabricated' }, context), /verbatim/);
    const answer = { id: followup.id, quote: 'it is on the shelf' };
    const accepted = cases.answerFromTurn(operation.id, 'tool', answer, context);
    assert.deepEqual(cases.answerFromTurn(operation.id, 'tool', answer, context), accepted);
    assert.equal(cases.get(p, followup.id).status, 'resolved');
    assert.deepEqual(cases.history(p, followup.id)[0].data.evidence, [accepted.evidence]);
  } finally { store.close(); await rm(root, { force: true, recursive: true }); }
});
