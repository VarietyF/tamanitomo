import { readFile } from 'node:fs/promises';

const load = async path => JSON.parse(await readFile(new URL('../' + path, import.meta.url), 'utf8'));
const [plan, baseline, ledger] = await Promise.all([
  load('spec/pi-fork-agent-plan.json'), load('spec/pi-fork-parity-inventory.json'), load('verification/agent-state.json'),
]);
if (plan.baseline.upstreamCommit !== baseline.baseline.tamanitomo || ledger.baseline !== baseline.baseline.tamanitomo) {
  throw new Error('Verification references disagree on the pinned upstream commit.');
}
const rows = Object.entries(baseline)
  .filter(([, value]) => Array.isArray(value))
  .flatMap(([, value]) => value.filter(item => item && typeof item === 'object' && item.id));
const receipts = ledger.parity ?? {};
const pending = rows.filter(row => {
  const receipt = receipts[row.id];
  return !['passed', 'outside-exposed-baseline'].includes(receipt?.status) ||
    !receipt?.revision || !receipt?.evidence ||
    (receipt.status === 'outside-exposed-baseline' && !receipt?.reason);
});
const tickets = plan.tickets.filter(ticket => ledger.tickets[ticket.id]?.status !== 'passed');
console.log(JSON.stringify({
  baseline: baseline.baseline.tamanitomo, rows: rows.length, pendingRows: pending.length,
  pendingOwners: [...new Set(pending.map(row => row.owner))], pendingTickets: tickets.map(row => row.id),
}, null, 2));
process.exitCode = pending.length || tickets.length ? 1 : 0;
