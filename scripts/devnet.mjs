// Runs two real auctions on Devnet and records them in evidence/devnet.json.
//
//   node scripts/devnet.mjs keys     create throwaway keys, print what to fund
//   node scripts/devnet.mjs deploy   deploy build/program.so with the Solana CLI
//   node scripts/devnet.mjs run      run both auctions and write the evidence
//   node scripts/devnet.mjs verify   re-check the evidence against the chain
//
// YUFTI_LOCAL=1 rehearses the same thing on a solana-test-validator at
// 127.0.0.1. A rehearsal writes to .keys/local/, never to evidence/.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import web3 from '@solana/web3.js';
import { decodeAccount, decodeEvents, ERRORS, spl, Yufti } from '../lib/yufti.mjs';

const { Keypair, PublicKey, SystemProgram, Transaction } = web3;
const LOCAL = process.env.YUFTI_LOCAL === '1';
const URL_RPC = LOCAL ? 'http://127.0.0.1:8899' : process.env.YUFTI_RPC ?? 'https://api.devnet.solana.com';
const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const path = p => fileURLToPath(new URL(`../${p}`, import.meta.url));
const KEYS = path(LOCAL ? '.keys/local' : '.keys');
const EVIDENCE = LOCAL ? `${KEYS}/evidence.json` : path('evidence/devnet.json');
const sha256 = b => createHash('sha256').update(b).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- RPC ----

let nextCall = Promise.resolve();
function paced() { // the public endpoint rate-limits bursts
  const turn = nextCall;
  nextCall = turn.then(() => sleep(LOCAL ? 0 : 120));
  return turn;
}
async function rpc(method, params = []) {
  for (let attempt = 0; ; attempt++) {
    await paced();
    let reply;
    try {
      const response = await fetch(URL_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      if (response.status !== 429 && response.status < 500) reply = await response.json();
    } catch (error) { if (attempt >= 8) throw error; }
    if (reply?.error) throw Object.assign(new Error(`${method}: ${JSON.stringify(reply.error)}`), { rpc: reply.error });
    if (reply) return reply.result;
    if (attempt >= 8) throw new Error(`${method}: RPC unavailable`);
    await sleep(500 * 2 ** Math.min(attempt, 4)); // safe: resending identical signed bytes is idempotent
  }
}
async function guard() {
  const genesis = await rpc('getGenesisHash');
  if (LOCAL) assert.notEqual(genesis, DEVNET_GENESIS);
  else assert.equal(genesis, DEVNET_GENESIS, 'This RPC is not Devnet. Nothing was sent.');
  return genesis;
}
const account = async address => (await rpc('getAccountInfo', [String(address), { encoding: 'base64', commitment: 'confirmed' }])).value;
const balance = async address => BigInt((await rpc('getBalance', [String(address), { commitment: 'confirmed' }])).value);
const rent = async space => BigInt(await rpc('getMinimumBalanceForRentExemption', [space]));
const slot = () => rpc('getSlot', [{ commitment: 'confirmed' }]);
const raw = info => Buffer.from(info.data[0], 'base64');

// ---- Throwaway keys ----

function keypair(name) {
  mkdirSync(KEYS, { recursive: true, mode: 0o700 });
  const file = `${KEYS}/${name}.json`;
  if (!existsSync(file)) writeFileSync(file, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(file, 'utf8'))));
}

// ---- Deployment ----

const elf = () => readFileSync(path('build/program.so'));

async function onChainBinary(programId, size = elf().length) {
  const program = await account(programId);
  if (!program) return null;
  assert(program.executable && program.owner === LOADER.toBase58(), 'not an upgradeable program');
  const programData = new PublicKey(raw(program).subarray(4, 36));
  const data = raw(await account(programData));
  assert(data.subarray(45 + size).every(b => b === 0), 'unexpected bytes after the binary');
  return { programData: programData.toBase58(), deploySlot: Number(data.readBigUInt64LE(4)), sha256: sha256(data.subarray(45, 45 + size)), bytes: size };
}

async function deploy() {
  await guard();
  keypair('buffer'); // a saved buffer key lets an interrupted upload resume
  const args = ['program', 'deploy', path('build/program.so'), '--program-id', `${KEYS}/program.json`, '--buffer', `${KEYS}/buffer.json`, '--keypair', `${KEYS}/deployer.json`,
    '--url', URL_RPC, '--use-rpc', '--commitment', 'confirmed'];
  const done = spawnSync('solana', args, { stdio: 'inherit' });
  assert.equal(done.status, 0, 'solana program deploy failed');
  const chain = await onChainBinary(keypair('program').publicKey);
  assert.equal(chain.sha256, sha256(elf()), 'deployed bytes differ from build/program.so');
  console.log('on-chain binary matches build/program.so', chain);
}

// ---- Transactions ----

let deployer, program, yufti; // `verify` needs no keys and creates none
const evidence = { transactions: [] };
const errorNames = Object.fromEntries(Object.entries(ERRORS).map(([name, code]) => [code, name]));

/** Signs, sends without preflight and waits for a confirmed receipt. */
async function submit(ixs, signers) {
  const { blockhash, lastValidBlockHeight } = (await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }])).value;
  const tx = new Transaction({ feePayer: deployer.publicKey, blockhash, lastValidBlockHeight }).add(...ixs);
  tx.sign(deployer, ...signers);
  const wire = tx.serialize().toString('base64');
  const signature = await rpc('sendTransaction', [wire, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }]);
  for (let poll = 0; ; poll++) {
    await sleep(400);
    const status = (await rpc('getSignatureStatuses', [[signature]])).value[0];
    if (status && status.confirmationStatus !== 'processed') break;
    if (poll % 5 === 4) {
      if (await rpc('getBlockHeight', [{ commitment: 'confirmed' }]) > lastValidBlockHeight) throw new Error(`${signature} expired without landing`);
      await rpc('sendTransaction', [wire, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }]);
    }
  }
  for (let poll = 0; poll < 30; poll++) {
    const receipt = await rpc('getTransaction', [signature, { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]);
    if (receipt) return { signature, slot: receipt.slot, blockTime: receipt.blockTime, err: receipt.meta.err, computeUnits: receipt.meta.computeUnitsConsumed, logs: receipt.meta.logMessages };
    await sleep(500);
  }
  throw new Error(`${signature}: no receipt`);
}
async function ok(auction, label, ixs, ...signers) {
  const { err, logs, ...receipt } = await submit([ixs].flat(), signers);
  assert.equal(err, null, `${label}: ${receipt.signature} ${JSON.stringify(err)}\n${logs?.join('\n')}`);
  const events = JSON.parse(JSON.stringify(decodeEvents(logs ?? []), (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
  evidence.transactions.push({ auction, label, result: 'success', ...receipt, events });
  console.log(`  ok      ${label}  ${receipt.signature}`);
}
/** The transaction must land on-chain and fail with exactly `expected`. */
async function rejected(auction, label, expected, ix, ...signers) {
  const { err, logs, ...receipt } = await submit([ix], signers);
  const wanted = typeof expected === 'number' ? { Custom: expected } : expected;
  assert.deepEqual(err, { InstructionError: [0, wanted] }, `${label}: ${receipt.signature}`);
  const error = typeof expected === 'number' ? { code: expected, name: errorNames[expected] } : { name: expected };
  evidence.transactions.push({ auction, label, result: 'rejected', error, ...receipt });
  console.log(`  reject  ${label}  ${error.name}  ${receipt.signature}`);
}
async function reach(target, what) {
  for (let now = await slot(); now <= target; now = await slot()) {
    console.log(`  waiting for ${what}: ${Number(target) - now + 1} slots`);
    await sleep(Math.min(10_000, Math.max(400, (Number(target) - now) * 250)));
  }
}

// ---- The two auctions ----

const SOL = 1_000_000_000n;
const milli = n => BigInt(n) * SOL / 1000n;
const actors = ['seller', 'ada', 'bola', 'chidi', 'dayo'];

async function run() {
  const genesisHash = await guard();
  const chain = await onChainBinary(program);
  assert(chain, 'The program is not deployed. Run: node scripts/devnet.mjs deploy');
  assert.equal(chain.sha256, sha256(elf()), 'On-chain binary differs from build/program.so');
  Object.assign(evidence, {
    cluster: LOCAL ? 'local rehearsal' : 'devnet', genesisHash, programId: program.toBase58(), ...chain,
    buildSha256: sha256(elf()), sourceSha256: sha256(readFileSync(path('main.qora'))), startedAt: new Date().toISOString(),
  });

  const history = await rpc('getSignaturesForAddress', [chain.programData, { limit: 1000, commitment: 'confirmed' }]);
  evidence.deploySignature = history.find(h => h.slot === chain.deploySlot && !h.err)?.signature;
  assert(evidence.deploySignature, 'deploy transaction not found');

  // Fresh wallets per run keep every balance assertion exact.
  const runId = Date.now().toString(36);
  const who = Object.fromEntries(actors.map(name => [name, keypair(`${runId}-${name}`)]));
  const names = Object.fromEntries(actors.map(name => [who[name].publicKey.toBase58(), name]));
  evidence.actors = Object.fromEntries(actors.map(name => [name, who[name].publicKey.toBase58()]));
  const start = milli(50);
  const [auctionRent, openedRent, mintRent] = [await rent(234), await rent(80), await rent(spl.MINT_SPACE)];

  const mint = Keypair.generate();
  evidence.mint = mint.publicKey.toBase58();
  const tokens = name => spl.ata(who[name], mint);
  await ok('setup', 'Fund five throwaway wallets', actors.map(name => SystemProgram.transfer({ fromPubkey: deployer.publicKey, toPubkey: who[name].publicKey, lamports: start })));
  await ok('setup', 'Create the test token and 2,000 units for the seller', [
    spl.create(deployer, mint, spl.MINT_SPACE, mintRent), spl.initMint(mint, 0, deployer, null),
    spl.createAta(deployer, who.seller, mint), spl.mintTo(mint, tokens('seller'), deployer, 2000n),
  ], mint);
  await ok('setup', 'Create token accounts for the bidders', actors.slice(1).map(name => spl.createAta(deployer, who[name], mint)));

  const params = { item_amount: 1000n, reserve: milli(8), deposit: milli(20), bond: milli(5) };
  evidence.auctions = {};
  evidence.secretsNote = 'Salts and amounts below were secret until reveal. dayo never revealed.';

  async function open(key, title, auction_id, phases) {
    console.log(`\n${title}`);
    const vault = Keypair.generate();
    const address = yufti.auction(who.seller, auction_id);
    await ok(key, 'Seller creates the auction', yufti.instruction('create_auction', { ...params, auction_id, ...phases },
      { seller: who.seller, source: tokens('seller'), mint, vault }), who.seller, vault);
    const state = decodeAccount('Auction', raw(await account(address)));
    const record = evidence.auctions[key] = {
      title, address: address.toBase58(), auctionId: String(auction_id), seller: 'seller', vault: vault.publicKey.toBase58(),
      ...Object.fromEntries(['item_amount', 'reserve', 'deposit', 'bond', 'commit_end', 'reveal_end', 'grace_end'].map(k => [k, String(state[k])])), bids: [],
    };
    const ref = { seller: who.seller, auction_id };
    const a = {
      record, state, address, vault,
      seal(name, amount) {
        const salt = new Uint8Array(randomBytes(32));
        const bid = { name, bidder: who[name], amount, salt, opened: yufti.commitment(address, who[name], amount, salt) };
        // Written before sending: if this process dies, no bond is lost.
        writeFileSync(`${KEYS}/${runId}-${key}-${name}.secret.json`, JSON.stringify({ amount: String(amount), salt: Buffer.from(salt).toString('hex') }), { mode: 0o600 });
        record.bids.push({ bidder: name, amount: String(amount), salt: Buffer.from(salt).toString('hex'), commitment: bid.opened.toBase58() });
        return bid;
      },
      commit: (b, args = {}) => yufti.instruction('commit_bid', { ...ref, commitment: b.opened, ...args }, { bidder: b.bidder }),
      reveal: (b, args = {}) => yufti.instruction('reveal_bid', { ...ref, amount: b.amount, salt: b.salt, ...args }, { bidder: b.bidder }),
      settle: (b, destination) => yufti.instruction('settle', { auction_id }, { seller: who.seller, bidder: b.bidder, destination, mint, vault, opened: b.opened }),
      expire: () => yufti.instruction('expire', ref),
      refund: b => yufti.instruction('refund_loser', ref, { bidder: b.bidder, opened: b.opened }),
      forfeit: b => yufti.instruction('forfeit', ref, { bidder: b.bidder }),
      reclaim: () => yufti.instruction('reclaim', { auction_id }, { seller: who.seller, destination: tokens('seller'), mint, vault }),
    };
    return a;
  }
  const E = ERRORS;

  // Auction 1: three honest bids, one copycat who can never open the seal.
  const one = await open('full', 'Auction 1: Bola bids highest and pays Chidi\'s price', 1n, { commit_slots: 160n, reveal_slots: 200n, grace_slots: 5000n });
  const ada = one.seal('ada', milli(12)), bola = one.seal('bola', milli(18)), chidi = one.seal('chidi', milli(15));
  await Promise.all([ada, bola, chidi].map(b => ok('full', `${b.name} seals a bid`, one.commit(b), b.bidder)));
  const dayo = { name: 'dayo', bidder: who.dayo, amount: bola.amount, salt: bola.salt, opened: bola.opened };
  one.record.bids.push({ bidder: 'dayo', copied: 'bola', commitment: bola.opened.toBase58() });
  await ok('full', "dayo copies Bola's commitment", one.commit(dayo), who.dayo);
  await Promise.all([
    rejected('full', 'Reveal during the commit phase', E.RevealNotOpen, one.reveal(bola), who.bola),
    rejected('full', 'Seller bids on their own auction', E.SellerCannotBid, one.commit({ bidder: who.seller, opened: ada.opened }), who.seller),
  ]);
  await reach(one.state.commit_end, 'the reveal phase');
  await Promise.all([
    rejected('full', 'Ada raises her bid after sealing it', E.SealBroken, one.reveal(ada, { amount: milli(19) }), who.ada),
    rejected('full', 'Ada reveals with the wrong salt', E.SealBroken, one.reveal(ada, { salt: new Uint8Array(32).fill(7) }), who.ada),
  ]);
  await ok('full', 'ada opens her envelope', one.reveal(ada), who.ada);
  await ok('full', 'bola opens the envelope', one.reveal(bola), who.bola);
  await Promise.all([
    ok('full', 'chidi opens the envelope', one.reveal(chidi), who.chidi),
    rejected('full', "dayo replays Bola's now public amount and salt", E.SealBroken, one.reveal(dayo), who.dayo),
    rejected('full', 'Settle while bids are still being revealed', E.AuctionRunning, one.settle(bola, tokens('bola'))),
    rejected('full', 'Bola reveals the same envelope twice', 'IncorrectProgramId', one.reveal(bola), who.bola),
  ]);
  await reach(one.state.reveal_end, 'the end of the reveal phase');
  await Promise.all([
    rejected('full', 'Ada claims the prize as a loser', E.NotLeader, one.settle(ada, tokens('ada'))),
    rejected('full', "The prize is sent to Ada's token account", E.WrongOwner, one.settle(bola, tokens('ada'))),
    rejected('full', 'The leader asks for a loser refund', E.LeaderNotRefundable, one.refund(bola)),
    rejected('full', 'Expire before the grace period ends', E.GraceRunning, one.expire()),
    rejected('full', 'Seller reclaims despite a winner', E.HasLeader, one.reclaim(), who.seller),
  ]);
  await ok('full', 'Settled by a third party', one.settle(bola, tokens('bola')));
  await Promise.all([
    rejected('full', 'Settle again with a losing bid', E.NotOpen, one.settle(ada, tokens('ada'))),
    ok('full', 'ada gets the deposit back', one.refund(ada)),
    ok('full', 'chidi gets the deposit back', one.refund(chidi)),
    ok('full', 'dayo forfeits the bond', one.forfeit(dayo)),
  ]);
  assert.equal(await balance(who.ada.publicKey), start);
  assert.equal(await balance(who.chidi.publicKey), start);
  assert.equal(await balance(who.bola.publicKey), start - chidi.amount);
  assert.equal(await balance(who.dayo.publicKey), start - params.bond);
  assert.equal(await balance(who.seller.publicKey), start - auctionRent + chidi.amount);
  assert.equal(await balance(one.address), auctionRent + params.bond);
  assert.equal(spl.amount(raw(await account(tokens('bola')))), 1000n);
  const closed = decodeAccount('Auction', raw(await account(one.address)));
  assert.deepEqual([closed.status, closed.highest, closed.second, names[closed.leader]], ['Settled', bola.amount, chidi.amount, 'bola']);
  one.record.outcome = { status: 'Settled', winner: 'bola', highest: String(closed.highest), price: String(chidi.amount), tokens: '1000', bondsLocked: String(params.bond) };

  // Auction 2: one bid under the reserve and one bidder who never comes back.
  const two = await open('noWinner', 'Auction 2: no valid bid, so the seller takes the tokens back', 2n, { commit_slots: 120n, reveal_slots: 120n, grace_slots: 60n });
  const under = two.seal('ada', milli(6)), ghost = two.seal('dayo', milli(16));
  await Promise.all([under, ghost].map(b => ok('noWinner', `${b.name} seals a bid`, two.commit(b), b.bidder)));
  await reach(two.state.commit_end, 'the reveal phase');
  await ok('noWinner', 'ada reveals a bid below the reserve', two.reveal(under), who.ada);
  await rejected('noWinner', 'Seller reclaims before the reveal phase ends', E.AuctionRunning, two.reclaim(), who.seller);
  await reach(two.state.reveal_end, 'the end of the reveal phase');
  await rejected('noWinner', 'Dayo reveals too late', E.RevealClosed, two.reveal(ghost), who.dayo);
  await Promise.all([
    ok('noWinner', 'Seller reclaims the tokens', two.reclaim(), who.seller),
    ok('noWinner', 'ada gets the deposit back', two.refund(under)),
    ok('noWinner', 'dayo forfeits the bond', two.forfeit(ghost)),
  ]);
  await rejected('noWinner', 'Seller reclaims twice', E.NotOpen, two.reclaim(), who.seller);
  assert.equal(await balance(who.ada.publicKey), start);
  assert.equal(await balance(who.dayo.publicKey), start - 2n * params.bond);
  assert.equal(await balance(who.seller.publicKey), start - 2n * auctionRent + chidi.amount);
  assert.equal(spl.amount(raw(await account(tokens('seller')))), 1000n);
  assert.equal(await balance(two.address), auctionRent + params.bond);
  assert.equal(decodeAccount('Auction', raw(await account(two.address))).status, 'Reclaimed');
  two.record.outcome = { status: 'Reclaimed', winner: null, bondsLocked: String(params.bond) };

  evidence.balances = { startLamports: String(start), auctionRent: String(auctionRent), openedRent: String(openedRent) };
  for (const name of actors) evidence.balances[name] = String(await balance(who[name].publicKey));
  evidence.finishedAt = new Date().toISOString();
  evidence.transactions.sort((x, y) => x.slot - y.slot);
  if (!LOCAL) mkdirSync(path('evidence'), { recursive: true });
  writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`);
  const count = result => evidence.transactions.filter(t => t.result === result).length;
  console.log(`\n${count('success')} successful and ${count('rejected')} rejected transactions, all balances exact -> ${EVIDENCE}`);
}

/** Independent of `run`: trusts only the evidence file and the chain. */
async function verify() {
  const saved = JSON.parse(readFileSync(EVIDENCE, 'utf8'));
  assert.equal(await guard(), saved.genesisHash);
  const chain = await onChainBinary(new PublicKey(saved.programId), saved.bytes);
  assert.equal(chain.sha256, saved.buildSha256);
  const local = existsSync(path('build/program.so')) ? sha256(elf()) : null;
  if (local === null) console.log('note: no local build to compare');
  else if (local === chain.sha256) console.log('local build/program.so is byte-identical to the deployed program');
  else console.log(`note: local build ${local} differs. The binary embeds the cargo home path, so set CARGO_HOME=/root/.cargo to reproduce it.`);
  const client = new Yufti(saved.programId);
  for (const a of Object.values(saved.auctions))
    for (const b of a.bids.filter(b => b.salt))
      assert.equal(client.commitment(a.address, saved.actors[b.bidder], b.amount, Buffer.from(b.salt, 'hex')).toBase58(), b.commitment);
  for (const t of saved.transactions) {
    const receipt = await rpc('getTransaction', [t.signature, { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]);
    assert(receipt, `${t.signature} not found`);
    assert.equal(receipt.slot, t.slot);
    const expected = t.result === 'success' ? null : { InstructionError: [0, t.error.code === undefined ? t.error.name : { Custom: t.error.code }] };
    assert.deepEqual(receipt.meta.err, expected, t.label);
  }
  console.log(`verified ${saved.transactions.length} transactions, ${Object.keys(saved.auctions).length} auctions and the deployed binary ${chain.sha256}`);
}

async function keys() {
  await guard();
  const size = elf().length;
  const deployment = await rent(size + 45) + await rent(36);
  const have = await balance(deployer.publicKey);
  const sol = n => (Number(n) / 1e9).toFixed(4);
  console.log(`deployer  ${deployer.publicKey.toBase58()}\nprogram   ${program.toBase58()}`);
  console.log(`rent for the program  ${sol(deployment)} SOL\nboth auctions         about 0.30 SOL\nbalance now           ${sol(have)} SOL`);
}

const commands = { keys, deploy, run, verify };
const command = commands[process.argv[2]];
if (!command) { console.error(`usage: node scripts/devnet.mjs ${Object.keys(commands).join('|')}`); process.exit(2); }
if (command !== verify) {
  deployer = keypair('deployer');
  program = keypair('program').publicKey;
  yufti = new Yufti(program);
}
await command();
