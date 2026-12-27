// A fresh LiteSVM per test, running the same program.so that is deployed.
// Signature and blockhash checks stay on. A separate fee payer signs every
// transaction, so all other balances can be asserted to the exact lamport.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import web3 from '@solana/web3.js';
import { decodeAccount, decodeEvents, spl, TOKEN_PROGRAM, Yufti } from '../lib/yufti.mjs';

const require = createRequire(import.meta.url);
const { LiteSvm, FailedTransactionMetadata, InstructionErrorCustom, TransactionErrorInstructionError } =
  require(require.resolve('litesvm').replace(/index\.js$/, 'internal.js'));
const { Keypair, SystemProgram, Transaction } = web3;

// Values of litesvm's InstructionErrorFieldless, a const enum with no runtime names.
const NATIVE = { 3: 'InvalidAccountData', 6: 'IncorrectProgramId', 7: 'MissingRequiredSignature', 8: 'AccountAlreadyInitialized', 34: 'InvalidSeeds' };

const path = p => fileURLToPath(new URL(`../${p}`, import.meta.url));
const sha256 = b => createHash('sha256').update(b).digest('hex');

if (!existsSync(path('build/program.so'))) throw new Error('build/program.so is missing. Run: npm run build');
const manifest = JSON.parse(readFileSync(path('build/program.manifest.json')));
assert.equal(sha256(readFileSync(path('main.qora'))), manifest.source.sha256, 'main.qora changed. Run: npm run build');
assert.equal(sha256(readFileSync(path('build/program.so'))), manifest.artifact.sha256, 'program.so does not match its manifest');
assert.equal(sha256(readFileSync(path('idl/yufti.json'))), manifest.idl.sha256, 'idl/yufti.json is stale. Run: npm run build');

export const SOL = 1_000_000_000n;
export const START = 10n * SOL;
export const salt = () => new Uint8Array(randomBytes(32));

// Written out by hand, not read from the IDL, so a shifted code fails a test.
export const E = {
  InvalidAmount: 1024, InvalidPhase: 1025, WrongOwner: 1026, SellerCannotBid: 1027, CommitClosed: 1028,
  RevealNotOpen: 1029, RevealClosed: 1030, SealBroken: 1031, AuctionRunning: 1032, GraceRunning: 1033,
  NotOpen: 1034, NotLeader: 1035, LeaderNotRefundable: 1036, NoLeader: 1037, HasLeader: 1038,
  Constraint: 4, InvalidAccount: 3, TokenFrozen: 17,
};

const pk = v => v.publicKey ?? v;

export class World {
  constructor() {
    this.svm = new LiteSvm();
    this.svm.setSigverify(true);
    this.svm.setBlockhashCheck(true);
    this.svm.warpToSlot(1000n);
    this.programId = Keypair.generate().publicKey;
    this.svm.addProgramFromFile(this.programId.toBytes(), path('build/program.so'));
    this.yufti = new Yufti(this.programId);
    this.payer = this.wallet(1000n * SOL);
    this.seller = this.wallet();
    this.mint = this.newMint();
    this.sellerTokens = this.tokenAccount(this.seller, this.mint, 1_000_000n);
  }

  wallet(lamports = START) {
    const pair = Keypair.generate();
    this.svm.airdrop(pair.publicKey.toBytes(), lamports);
    return pair;
  }
  rent(space) { return this.svm.minimumBalanceForRentExemption(BigInt(space)); }
  lamports(address) { return this.svm.getBalance(pk(address).toBytes()) ?? 0n; }
  exists(address) { const a = this.svm.getAccount(pk(address).toBytes()); return !!a && a.lamports() > 0n; }
  data(address) { return this.svm.getAccount(pk(address).toBytes()).data(); }
  tokens(address) { return spl.amount(this.data(address)); }
  read(type, address) { return decodeAccount(type, this.data(address)); }
  slot() { return this.svm.getClock().slot; }
  warp(slot) { this.svm.warpToSlot(BigInt(slot)); }
  snapshot(address) {
    const a = this.svm.getAccount(pk(address).toBytes());
    return a && [a.lamports(), Buffer.from(a.data()).toString('hex'), Buffer.from(a.owner()).toString('hex')];
  }
  /** Deploys a program at a wallet's own address, as its key holder could. */
  turnIntoProgram(address) { this.svm.addProgramFromFile(pk(address).toBytes(), path('build/program.so')); }

  execute(ixs, signers) {
    this.svm.expireBlockhash();
    const tx = new Transaction({ feePayer: this.payer.publicKey, recentBlockhash: this.svm.latestBlockhash() }).add(...ixs);
    tx.sign(this.payer, ...signers);
    return this.svm.sendLegacyTransaction(tx.serialize());
  }
  /** Must succeed. Returns the decoded events. */
  ok(ix, ...signers) {
    const result = this.execute([ix].flat(), signers);
    assert(!(result instanceof FailedTransactionMetadata), `${result}\n${result instanceof FailedTransactionMetadata ? result.meta().logs().join('\n') : ''}`);
    this.lastUnits = Number(result.computeUnitsConsumed());
    return decodeEvents(result.logs());
  }
  /** Must fail with exactly this code (number) or native error (string), changing nothing. */
  rejects(expected, ix, ...signers) {
    const before = ix.keys.map(k => this.snapshot(k.pubkey));
    const result = this.execute([ix], signers);
    assert(result instanceof FailedTransactionMetadata, `expected ${expected}, but it succeeded`);
    const error = result.err();
    assert(error instanceof TransactionErrorInstructionError, `not an instruction error: ${result}`);
    const inner = error.err();
    const actual = inner instanceof InstructionErrorCustom ? inner.code : NATIVE[inner] ?? `native error ${inner}`;
    assert.equal(actual, expected, result.meta().logs().join('\n'));
    ix.keys.forEach((k, i) => assert.deepEqual(this.snapshot(k.pubkey), before[i], 'a rejected transaction changed state'));
  }

  newMint(freeze = this.payer) {
    const mint = Keypair.generate();
    this.ok([spl.create(this.payer, mint, spl.MINT_SPACE, this.rent(spl.MINT_SPACE)), spl.initMint(mint, 6, this.payer, freeze)], mint);
    return mint.publicKey;
  }
  tokenAccount(owner, mint = this.mint, amount = 0n) {
    const account = Keypair.generate();
    const ixs = [spl.create(this.payer, account, spl.ACCOUNT_SPACE, this.rent(spl.ACCOUNT_SPACE)), spl.initAccount(account, mint, owner)];
    if (amount > 0n) ixs.push(spl.mintTo(mint, account, this.payer, amount));
    this.ok(ixs, account);
    return account.publicKey;
  }
  fund(address, lamports) { this.ok(SystemProgram.transfer({ fromPubkey: this.payer.publicKey, toPubkey: pk(address), lamports })); }

  auction(options = {}) { return new AuctionUnderTest(this, options); }
}

let nextId = 1n;

/** One auction plus shorthand for each instruction. `over` replaces accounts or arguments. */
export class AuctionUnderTest {
  constructor(world, { create = true, ...options } = {}) {
    this.w = world;
    this.id = options.auction_id ?? nextId++;
    this.seller = options.seller ?? world.seller;
    this.vault = Keypair.generate();
    this.params = {
      item_amount: 1000n, reserve: SOL / 2n, deposit: 2n * SOL, bond: SOL / 10n,
      commit_slots: 100n, reveal_slots: 100n, grace_slots: 100n, ...options, auction_id: this.id,
    };
    delete this.params.seller;
    this.address = world.yufti.auction(this.seller, this.id);
    if (create) {
      world.ok(this.createIx(), this.seller, this.vault);
      this.commitEnd = this.state().commit_end;
      this.revealEnd = this.state().reveal_end;
      this.graceEnd = this.state().grace_end;
    }
  }
  state() { return this.w.read('Auction', this.address); }
  ref() { return { seller: this.seller, auction_id: this.id }; }
  createIx({ args = {}, accounts = {} } = {}) {
    return this.w.yufti.instruction('create_auction', { ...this.params, ...args },
      { seller: this.seller, source: this.w.sellerTokens, mint: this.w.mint, vault: this.vault, ...accounts });
  }
  /** Creates a bidder with a secret amount and salt. Nothing is sent yet. */
  bid(amount, bidder = this.w.wallet()) {
    const s = salt();
    const opened = this.w.yufti.commitment(this.address, bidder, amount, s);
    return { bidder, amount, salt: s, opened, envelope: this.w.yufti.envelope(this.address, bidder) };
  }
  commitIx(b, over = {}) {
    return this.w.yufti.instruction('commit_bid', { ...this.ref(), commitment: b.opened, ...over.args }, { bidder: b.bidder, ...over.accounts });
  }
  revealIx(b, over = {}) {
    return this.w.yufti.instruction('reveal_bid', { ...this.ref(), amount: b.amount, salt: b.salt, ...over.args }, { bidder: b.bidder, ...over.accounts });
  }
  settleIx(b, destination, over = {}) {
    return this.w.yufti.instruction('settle', { auction_id: this.id, ...over.args },
      { seller: this.seller, bidder: b.bidder, destination, mint: this.w.mint, vault: this.vault, opened: b.opened, ...over.accounts });
  }
  expireIx(over = {}) { return this.w.yufti.instruction('expire', { ...this.ref(), ...over.args }, over.accounts); }
  refundIx(b, over = {}) {
    return this.w.yufti.instruction('refund_loser', { ...this.ref(), ...over.args }, { bidder: b.bidder, opened: b.opened, ...over.accounts });
  }
  forfeitIx(b, over = {}) {
    return this.w.yufti.instruction('forfeit', { ...this.ref(), ...over.args }, { bidder: b.bidder, ...over.accounts });
  }
  reclaimIx(destination = this.w.sellerTokens, over = {}) {
    return this.w.yufti.instruction('reclaim', { auction_id: this.id, ...over.args },
      { seller: this.seller, destination, mint: this.w.mint, vault: this.vault, ...over.accounts });
  }
  commit(...bids) { for (const b of bids) this.w.ok(this.commitIx(b), b.bidder); return bids[0]; }
  toReveal() { this.w.warp(this.commitEnd + 1n); }
  reveal(...bids) { for (const b of bids) this.w.ok(this.revealIx(b), b.bidder); }
  toSettle() { this.w.warp(this.revealEnd + 1n); }
  toExpiry() { this.w.warp(this.graceEnd + 1n); }
  /** Commits then reveals, in order, and moves past reveal_end. */
  run(...amounts) {
    const bids = amounts.map(a => this.bid(a));
    this.commit(...bids);
    this.toReveal();
    this.reveal(...bids);
    this.toSettle();
    return bids;
  }
}

export const SPACE = { auction: 234, envelope: 104, opened: 80 };
export { spl, TOKEN_PROGRAM };
