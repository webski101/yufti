import assert from 'node:assert/strict';
import { test } from 'node:test';
import web3 from '@solana/web3.js';
import { ERRORS, IDL } from '../lib/yufti.mjs';
import { E, SOL, START, SPACE, World, salt, spl } from './world.mjs';

const { Keypair, PublicKey } = web3;
const unsigned = (ix, i) => { ix.keys[i] = { ...ix.keys[i], isSigner: false }; return ix; };

test('error codes in the IDL are the ones asserted here', () => {
  for (const [name, code] of Object.entries(ERRORS)) assert.equal(E[name], code, name);
  assert.equal(Object.keys(ERRORS).length, 15);
  assert.equal(IDL.instructions.length, 8);
});

// ---- create_auction ----

test('create: zero or oversized amounts', () => {
  const w = new World();
  const a = w.auction({ create: false });
  for (const args of [{ item_amount: 0n }, { reserve: 0n }, { bond: 0n }, { reserve: 2n * SOL + 1n }, { bond: 2n * SOL + 1n }, { deposit: 0n }])
    w.rejects(E.InvalidAmount, a.createIx({ args }), w.seller, a.vault);
});

test('create: zero or oversized phases', () => {
  const w = new World();
  const a = w.auction({ create: false });
  for (const phase of ['commit_slots', 'reveal_slots', 'grace_slots'])
    for (const value of [0n, 1_512_001n, (1n << 64n) - 1n])
      w.rejects(E.InvalidPhase, a.createIx({ args: { [phase]: value } }), w.seller, a.vault);
});

test('create: tokens must belong to the seller, and the id must be new', () => {
  const w = new World();
  const a = w.auction({ create: false });
  const other = w.tokenAccount(w.wallet(), w.mint, 5000n);
  w.rejects(E.WrongOwner, a.createIx({ accounts: { source: other } }), w.seller, a.vault);
  w.rejects(E.Constraint, a.createIx({ accounts: { mint: w.newMint() } }), w.seller, a.vault);
  w.rejects(1, a.createIx({ args: { item_amount: 1_000_001n } }), w.seller, a.vault); // SPL Token: insufficient funds
  w.rejects(E.Constraint, a.createIx({ args: { token_id: new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb') } }), w.seller, a.vault);
  w.ok(a.createIx(), w.seller, a.vault);
  const fresh = Keypair.generate();
  w.rejects('AccountAlreadyInitialized', a.createIx({ accounts: { vault: fresh } }), w.seller, fresh);
});

// ---- commit_bid ----

test('commit: late, by the seller, or twice', () => {
  const w = new World();
  const a = w.auction();
  const b = a.bid(SOL), late = a.bid(SOL);
  w.rejects(E.SellerCannotBid, a.commitIx(a.bid(SOL, w.seller)), w.seller);
  a.commit(b);
  w.rejects('AccountAlreadyInitialized', a.commitIx(b), b.bidder);
  a.toReveal();
  w.rejects(E.CommitClosed, a.commitIx(late), late.bidder);
});

// ---- reveal_bid ----

test('reveal: early, late, or twice', () => {
  const w = new World();
  const a = w.auction();
  const b = a.bid(SOL), slow = a.bid(SOL);
  a.commit(b, slow);
  w.rejects(E.RevealNotOpen, a.revealIx(b), b.bidder);
  a.toReveal();
  a.reveal(b);
  w.rejects('IncorrectProgramId', a.revealIx(b), b.bidder); // the envelope no longer exists
  a.toSettle();
  w.rejects(E.RevealClosed, a.revealIx(slow), slow.bidder);
});

test('reveal: changed amount or wrong salt breaks the seal', () => {
  const w = new World();
  const a = w.auction();
  const b = a.commit(a.bid(SOL));
  a.toReveal();
  for (const args of [{ amount: SOL + 1n }, { amount: SOL - 1n }, { salt: salt() }]) {
    // Honest derivation for the false opening: a valid PDA, but not the sealed one.
    w.rejects(E.SealBroken, a.revealIx(b, { args }), b.bidder);
    // The sealed address with a false opening: Qora's own derivation refuses it.
    w.rejects('InvalidSeeds', a.revealIx(b, { args, accounts: { opened: b.opened } }), b.bidder);
  }
  a.reveal(b);
});

test('reveal: a sealed amount of zero or above the deposit is not a bid', () => {
  const w = new World();
  const a = w.auction();
  const zero = a.bid(0n), over = a.bid(2n * SOL + 1n), max = a.bid((1n << 64n) - 1n);
  a.commit(zero, over, max);
  a.toReveal();
  for (const b of [zero, over, max]) w.rejects(E.InvalidAmount, a.revealIx(b), b.bidder);
  a.toSettle();
  for (const b of [zero, over, max]) w.ok(a.forfeitIx(b));
  assert.equal(w.lamports(a.address), w.rent(SPACE.auction) + 3n * SOL / 10n);
});

test('reveal: a copied commitment cannot be opened by the copier', () => {
  const w = new World();
  const a = w.auction();
  const alice = a.bid(SOL);
  const eve = a.bid(alice.amount);
  a.commit(alice);
  w.ok(a.commitIx(eve, { args: { commitment: alice.opened } }), eve.bidder);
  a.toReveal();
  a.reveal(alice); // Eve now knows Alice's amount and salt
  const stolen = { ...alice, bidder: eve.bidder };
  w.rejects(E.SealBroken, a.revealIx(stolen), eve.bidder);
  w.rejects('InvalidSeeds', a.revealIx(stolen, { accounts: { opened: alice.opened } }), eve.bidder);
  a.toSettle();
  w.ok(a.forfeitIx(eve)); // and copying costs the bond
  assert.equal(w.lamports(eve.bidder), START - SOL / 10n);
});

test('reveal: only the bidder can open their envelope', () => {
  const w = new World();
  const a = w.auction();
  const b = a.commit(a.bid(SOL)), eve = w.wallet();
  a.toReveal();
  w.rejects('MissingRequiredSignature', unsigned(a.revealIx(b), 0));
  w.rejects('InvalidSeeds', a.revealIx(b, { accounts: { bidder: eve, envelope: b.envelope } }), eve);
});

test('cross-auction replay: a seal from one auction is worthless in another', () => {
  const w = new World();
  const a = w.auction(), other = w.auction();
  const b = a.bid(SOL);
  a.commit(b);
  w.ok(other.commitIx(b), b.bidder); // same commitment bytes, other auction
  other.toReveal();
  w.rejects(E.SealBroken, other.revealIx(b), b.bidder);
  w.rejects('InvalidSeeds', other.revealIx(b, { accounts: { opened: b.opened } }), b.bidder);
  const crossed = a.revealIx(b, { accounts: { envelope: w.yufti.envelope(other.address, b.bidder) } });
  w.rejects('InvalidSeeds', crossed, b.bidder);
});

test('cross-auction replay: an opened bid cannot be cashed in elsewhere', () => {
  const w = new World();
  const a = w.auction(), other = w.auction();
  const [win, lose] = a.run(SOL, SOL / 2n);
  w.rejects(E.Constraint, other.openedIx('refund_loser', lose));
  w.rejects(E.Constraint, other.openedIx('expire', win));
  w.rejects(E.Constraint, other.settleIx(win, w.tokenAccount(win.bidder)));
});

// ---- settle ----

test('settle: early, wrong winner, wrong destination, wrong accounts', () => {
  const w = new World();
  const a = w.auction();
  const win = a.bid(SOL), lose = a.bid(SOL / 2n);
  a.commit(win, lose);
  a.toReveal();
  a.reveal(win, lose);
  const prize = w.tokenAccount(win.bidder), loot = w.tokenAccount(lose.bidder);
  w.rejects(E.AuctionRunning, a.settleIx(win, prize));
  a.toSettle();
  w.rejects(E.NotLeader, a.settleIx(lose, loot));
  w.rejects(E.WrongOwner, a.settleIx(win, loot));
  w.rejects(E.Constraint, a.settleIx(lose, loot, { accounts: { opened: win.opened } }));
  // Wrong vault: an attacker's empty account, and another auction's vault.
  const other = w.auction();
  w.rejects(E.Constraint, a.settleIx(win, prize, { accounts: { vault: w.tokenAccount(w.seller) } }));
  w.rejects(E.Constraint, a.settleIx(win, prize, { accounts: { vault: other.vault } }));
  // Wrong mint, and a destination that holds another mint.
  const mint = w.newMint();
  w.rejects(E.Constraint, a.settleIx(win, prize, { accounts: { mint } }));
  w.rejects(E.Constraint, a.settleIx(win, w.tokenAccount(win.bidder, mint)));
  // The proceeds cannot be redirected: the seller key is an auction seed.
  w.rejects('InvalidSeeds', a.settleIx(win, prize, { accounts: { seller: lose.bidder, auction: a.address } }));
  w.rejects('InvalidSeeds', a.settleIx(win, prize, { accounts: { auction: other.address } }));
  w.rejects(E.InvalidAccount, a.settleIx(win, a.vault)); // one account in two roles
  w.ok(a.settleIx(win, prize));
});

test('settle: twice', () => {
  const w = new World();
  const a = w.auction();
  const [win, lose] = a.run(SOL, SOL / 2n);
  const prize = w.tokenAccount(win.bidder);
  w.ok(a.settleIx(win, prize));
  w.rejects('IncorrectProgramId', a.settleIx(win, prize)); // the winning bid account is gone
  w.rejects(E.NotOpen, a.settleIx(lose, w.tokenAccount(lose.bidder))); // a live bid hits the status check
  a.toExpiry();
  w.rejects(E.NotOpen, a.openedIx('expire', lose));
});

test('settle and reclaim: an empty decoy vault owned by the auction PDA', () => {
  // The dangerous wrong vault: the PDA can sign for it, so SPL Token would not
  // object. Without has_one the winner would pay and receive zero tokens.
  const w = new World();
  const a = w.auction(), empty = w.auction();
  const [win] = a.run(SOL);
  w.rejects(E.Constraint, a.settleIx(win, w.tokenAccount(win.bidder), { accounts: { vault: w.tokenAccount(a.address) } }));
  w.rejects(E.Constraint, empty.reclaimIx(w.sellerTokens, { accounts: { vault: w.tokenAccount(empty.address) } }), w.seller);
});

// ---- refund_loser and forfeit ----

test('refund: early, to the leader, or to someone else', () => {
  const w = new World();
  const a = w.auction();
  const win = a.bid(SOL), lose = a.bid(SOL / 2n), eve = w.wallet();
  a.commit(win, lose);
  a.toReveal();
  a.reveal(win, lose);
  w.rejects(E.AuctionRunning, a.openedIx('refund_loser', lose));
  a.toSettle();
  w.rejects(E.LeaderNotRefundable, a.openedIx('refund_loser', win));
  w.rejects(E.Constraint, a.openedIx('refund_loser', lose, { accounts: { bidder: eve } }));
  w.ok(a.openedIx('refund_loser', lose));
  w.rejects('IncorrectProgramId', a.openedIx('refund_loser', lose));
});

test('refund: an envelope is not an opened bid', () => {
  const w = new World();
  const a = w.auction();
  const ghost = a.commit(a.bid(SOL));
  a.toSettle();
  w.rejects('InvalidAccountData', a.openedIx('refund_loser', ghost, { accounts: { opened: ghost.envelope } }));
});

test('forfeit: early, after a reveal, twice, or paying someone else', () => {
  const w = new World();
  const a = w.auction();
  const ghost = a.bid(SOL), honest = a.bid(SOL), eve = w.wallet();
  a.commit(ghost, honest);
  w.rejects(E.AuctionRunning, a.forfeitIx(ghost));
  a.toReveal();
  a.reveal(honest);
  w.rejects(E.AuctionRunning, a.forfeitIx(ghost));
  a.toSettle();
  w.rejects('IncorrectProgramId', a.forfeitIx(honest));
  w.rejects('InvalidSeeds', a.forfeitIx(ghost, { accounts: { bidder: eve, envelope: ghost.envelope } }));
  w.ok(a.forfeitIx(ghost));
  w.rejects('IncorrectProgramId', a.forfeitIx(ghost));
});

// ---- expire and reclaim ----

test('expire: early, without a leader, or paying a loser', () => {
  const w = new World();
  const a = w.auction(), empty = w.auction();
  const win = a.bid(SOL), lose = a.bid(SOL / 2n), under = empty.bid(1n);
  a.commit(win, lose);
  empty.commit(under);
  a.toReveal();
  a.reveal(win, lose);
  empty.reveal(under);
  a.toSettle();
  w.rejects(E.GraceRunning, a.openedIx('expire', win));
  a.toExpiry();
  w.rejects(E.NotLeader, a.openedIx('expire', lose));
  w.rejects(E.Constraint, a.openedIx('expire', win, { accounts: { bidder: lose.bidder } }));
  w.rejects(E.NoLeader, empty.openedIx('expire', under));
  w.ok(a.openedIx('expire', win));
});

test('settle and expire are impossible after expire', () => {
  const w = new World();
  const a = w.auction();
  const [win, lose] = a.run(SOL, SOL / 2n);
  a.toExpiry();
  w.ok(a.openedIx('expire', win));
  w.rejects('IncorrectProgramId', a.settleIx(win, w.tokenAccount(win.bidder)));
  w.rejects(E.NotOpen, a.settleIx(lose, w.tokenAccount(lose.bidder)));
  w.rejects(E.NotOpen, a.openedIx('expire', lose));
});

test('reclaim: early, with a winner, after settle, twice, or by a stranger', () => {
  const w = new World();
  const a = w.auction(), empty = w.auction();
  const win = a.bid(SOL), eve = w.wallet();
  a.commit(win);
  w.rejects(E.AuctionRunning, empty.reclaimIx(), w.seller);
  a.toReveal();
  a.reveal(win);
  w.rejects(E.AuctionRunning, empty.reclaimIx(), w.seller);
  a.toSettle();
  w.rejects(E.HasLeader, a.reclaimIx(), w.seller);
  a.toExpiry();
  w.rejects(E.HasLeader, a.reclaimIx(), w.seller); // expire has to happen first
  w.ok(a.settleIx(win, w.tokenAccount(win.bidder)));
  w.rejects(E.NotOpen, a.reclaimIx(), w.seller);

  w.rejects('MissingRequiredSignature', unsigned(empty.reclaimIx(), 0));
  w.rejects('InvalidSeeds', empty.reclaimIx(w.tokenAccount(eve), { accounts: { seller: eve, auction: empty.address } }), eve);
  w.rejects(E.WrongOwner, empty.reclaimIx(w.tokenAccount(eve)), w.seller);
  w.rejects(E.Constraint, empty.reclaimIx(w.sellerTokens, { accounts: { vault: w.tokenAccount(w.seller) } }), w.seller);
  w.rejects(E.Constraint, empty.reclaimIx(w.sellerTokens, { accounts: { mint: w.newMint() } }), w.seller);
  w.ok(empty.reclaimIx(), w.seller);
  w.rejects(E.NotOpen, empty.reclaimIx(), w.seller);
});

test('reclaim after expire works once', () => {
  const w = new World();
  const a = w.auction();
  const [win] = a.run(SOL);
  a.toExpiry();
  w.ok(a.openedIx('expire', win));
  w.ok(a.reclaimIx(), w.seller);
  w.rejects(E.NotOpen, a.reclaimIx(), w.seller);
});

// ---- Documented limitation, kept as a test so the README stays honest. ----

test('known limitation: a leader wallet turned into a program blocks settle and expire', () => {
  const w = new World();
  const a = w.auction();
  const [win] = a.run(SOL);
  const prize = w.tokenAccount(win.bidder);
  w.turnIntoProgram(win.bidder);
  w.rejects('InvalidAccountData', a.settleIx(win, prize));
  a.toExpiry();
  w.rejects('InvalidAccountData', a.openedIx('expire', win));
  assert.equal(w.lamports(win.opened), w.rent(SPACE.opened) + 2n * SOL); // it costs them the whole deposit
});
