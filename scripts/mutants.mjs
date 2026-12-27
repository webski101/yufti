// Mutation check: weaken main.qora one line at a time, rebuild, and require the
// VM suite to fail. A surviving mutant means a rule nobody is testing.
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const source = readFileSync(join(root, 'main.qora'), 'utf8');
const WORKERS = Number(process.env.WORKERS ?? 4);

// [name, instruction it lives in, original text, replacement]
const mutants = [
  ['skip the seal check', 'reveal_bid', 'require(opened.key == envelope.commitment, YuftiError::SealBroken);', ''],
  ['ties go to the last reveal', 'reveal_bid', 'if (amount > highest)', 'if (amount >= highest)'],
  ['reserve is exclusive', 'reveal_bid', 'if (amount >= auction.reserve)', 'if (amount > auction.reserve)'],
  ['bids may exceed the deposit', 'reveal_bid', 'amount > 0 && amount <= auction.deposit', 'amount > 0'],
  ['reveal during the last commit slot', 'reveal_bid', 'now > auction.commit_end', 'now >= auction.commit_end'],
  ['reveal has no end', 'reveal_bid', 'require(now <= auction.reveal_end, YuftiError::RevealClosed);', ''],
  ['commit closes a slot early', 'commit_bid', 'clock::slot() <= auction.commit_end', 'clock::slot() < auction.commit_end'],
  ['seller may bid', 'commit_bid', 'require(bidder.key != seller, YuftiError::SellerCannotBid);', ''],
  ['settle during the last reveal slot', 'settle', 'clock::slot() > auction.reveal_end', 'clock::slot() >= auction.reveal_end'],
  ['anyone can win', 'settle', 'require(bidder.key == auction.leader, YuftiError::NotLeader);', ''],
  ['tokens go to any account', 'settle', 'require(token::owner(destination, token) == bidder.key, YuftiError::WrongOwner);', ''],
  ['donated tokens break close', 'settle', 'let tokens: u64 = token::amount(vault, token);', 'let tokens: u64 = auction.item_amount;'],
  ['settle leaves the auction open', 'settle', 'auction.status = Status::Settled;', ''],
  ['any vault is accepted', 'settle', ', has_one: vault]', ']'],
  ['leader takes a loser refund', 'refund_loser', 'require(bidder.key != auction.leader, YuftiError::LeaderNotRefundable);', ''],
  ['refund from another auction', 'refund_loser', '[has_one: auction, has_one: bidder]', '[has_one: bidder]'],
  ['ghosts keep their bond', 'forfeit', 'transfer_lamports(envelope, auction, auction.bond);', ''],
  ['expire during the last grace slot', 'expire', 'clock::slot() > auction.grace_end', 'clock::slot() >= auction.grace_end'],
  ['expire strands the leader deposit', 'expire', 'auction.leader = auction.seller;', ''],
  ['expire after settle', 'expire', 'require(auction.status == Status::Open, YuftiError::NotOpen);', ''],
  ['expire without a leader', 'expire', 'require(auction.leader != auction.seller, YuftiError::NoLeader);', ''],
  ['seller reclaims despite a winner', 'reclaim', 'require(auction.leader == seller.key, YuftiError::HasLeader);', ''],
  ['any vault can be reclaimed', 'reclaim', ', has_one: vault]', ']'],
  ['reclaim to any account', 'reclaim', 'require(token::owner(destination, token) == seller.key, YuftiError::WrongOwner);', ''],
];

function mutate([name, instruction, from, to]) {
  const start = source.indexOf(`instruction ${instruction}(`);
  const at = source.indexOf(from, start);
  const next = source.indexOf('\n    instruction ', start + 1);
  if (start < 0 || at < 0 || (next > 0 && at > next)) throw new Error(`Mutant no longer applies: ${name}`);
  return source.slice(0, at) + to + source.slice(at + from.length);
}
// `npm run mutants -- vault` runs only the mutants whose name contains "vault".
const only = process.argv[2];
if (only) mutants.splice(0, mutants.length, ...mutants.filter(m => m[0].includes(only)));
const sources = mutants.map(mutate); // fail fast if main.qora moved on

function run(command, args, cwd) {
  return new Promise(resolve => {
    let out = '';
    const child = spawn(command, args, { cwd });
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    child.on('close', code => resolve({ code, out }));
  });
}
const count = (out, what) => Number(new RegExp(`^ℹ ${what} (\\d+)$`, 'm').exec(out)?.[1] ?? NaN);

const work = mkdtempSync(join(tmpdir(), 'yufti-mutants-'));
const results = [];
let cursor = 0;
async function worker(n) {
  const dir = join(work, String(n));
  for (const item of ['build', 'idl', 'lib', 'tests', 'package.json']) cpSync(join(root, item), join(dir, item), { recursive: true, preserveTimestamps: true }); // keeps cargo's cache valid
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'));
  while (cursor < mutants.length) {
    const i = cursor++;
    const name = mutants[i][0];
    writeFileSync(join(dir, 'main.qora'), sources[i]);
    const build = await run('qora', ['build', 'main.qora', '--release'], dir);
    if (build.code !== 0) throw new Error(`${name} does not build:\n${build.out.slice(-1500)}`);
    cpSync(join(dir, 'build/program.idl.json'), join(dir, 'idl/yufti.json'));
    const suite = await run('node', ['--test', 'tests/success.test.mjs', 'tests/rejections.test.mjs'], dir);
    const failed = count(suite.out, 'fail'), passed = count(suite.out, 'pass');
    // Some tests must still pass: a suite that fails wholesale proves nothing.
    if (!(passed > 0)) throw new Error(`${name}: the suite did not run:\n${suite.out.slice(-1500)}`);
    results[i] = { mutant: name, killed: failed > 0, failingTests: failed };
    console.log(`${failed > 0 ? 'KILLED  ' : 'SURVIVED'} ${name} (${failed} failing)`);
  }
}
try {
  await Promise.all(Array.from({ length: WORKERS }, (_, n) => worker(n)));
} finally {
  rmSync(work, { recursive: true, force: true }); // only the temp directory made above
}
const killed = results.filter(r => r.killed).length;
if (!only) writeFileSync(join(root, 'reports/mutants.json'), `${JSON.stringify({ killed, total: mutants.length, results }, null, 2)}\n`);
console.log(`${killed}/${mutants.length} mutants killed`);
process.exit(killed === mutants.length ? 0 : 1);
