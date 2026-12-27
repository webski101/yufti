// Reads the raw Qora reports, refuses anything but a clean result for the
// current main.qora, and writes reports/summary.json.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const file = p => new URL(`../${p}`, import.meta.url);
const read = name => JSON.parse(readFileSync(file(`reports/${name}.json`)));
const sha = p => createHash('sha256').update(readFileSync(file(p))).digest('hex');
const functions = ['next_highest', 'next_second', 'clearing_price', 'refund_after'];
const summary = { scope: 'Pure functions only. Instructions, accounts, CPI and bytecode are not proved.', source: { file: 'main.qora', sha256: sha('main.qora') }, functions: {}, broken: {} };

for (const name of functions) {
  const row = summary.functions[name] = {};
  for (const [kind, status] of [['prove', 'PROVED_SUBSET'], ['property', 'TESTED_SUBSET'], ['fuzz', 'TESTED_SUBSET']]) {
    const report = read(`${kind}-${name}`);
    assert.equal(report.sources[0].sha256, summary.source.sha256, `${kind}-${name} is for another main.qora`);
    assert.deepEqual(report.results.map(r => [r.function, r.status]), [[name, status]]);
    row[kind] = { status, checked: report.results[0].checked, discarded: report.results[0].discarded };
    if (kind === 'prove') summary.solver = report.solver.version;
  }
}
const broken = read('broken-counterexamples');
assert.equal(broken.sources[0].sha256, sha('proofs/broken.qora'));
assert.equal(broken.results.length, 2);
for (const r of broken.results) {
  // FAILED with concrete inputs, not UNKNOWN, a timeout or a missing solver.
  assert.equal(r.status, 'FAILED');
  assert(Object.keys(r.findings[0].counterexample).length > 0);
  summary.broken[r.function] = { status: r.status, counterexample: r.findings[0].counterexample, violated: r.findings[0].location.sourceLine.trim() };
}
writeFileSync(file('reports/summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
for (const [name, row] of Object.entries(summary.functions))
  console.log(`${row.prove.status}  ${name}: ${row.prove.checked} obligations, ${row.property.checked} property and ${row.fuzz.checked} fuzz cases`);
for (const [name, b] of Object.entries(summary.broken))
  console.log(`COUNTEREXAMPLE (expected)  broken ${name}: ${Object.entries(b.counterexample).map(([k, v]) => `${k}=${v}`).join(', ')}`);
