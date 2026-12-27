import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SOL, START, SPACE, World, spl } from './world.mjs';

test('normal auction: highest bidder wins and pays the second price', () => {
  const w = new World();
  const a = w.auction();
  const auctionRent = w.rent(SPACE.auction);
  assert.equal(w.lamports(w.seller), START - auctionRent - w.rent(spl.ACCOUNT_SPACE));
  assert.equal(w.tokens(a.vault), 1000n);
  assert.equal(w.tokens(w.sellerTokens), 999_000n);

  const [low, high, mid] = [6n * SOL / 10n, 15n * SOL / 10n, 9n * SOL / 10n].map(x => a.bid(x));
  a.commit(low, high, mid);
  // Every envelope holds the same lamports, so nothing on-chain hints at a bid.
  for (const b of [low, high, mid]) {
    assert.equal(w.lamports(b.envelope), w.rent(SPACE.envelope) + 2n * SOL);
    assert.equal(w.lamports(b.bidder), START - w.rent(SPACE.envelope) - 2n * SOL);
  }
  assert.equal(a.state().sealed_count, 3n);

  a.toReveal();
  a.reveal(low, high, mid);
  for (const b of [low, high, mid]) {
    assert(!w.exists(b.envelope));
    assert.equal(w.lamports(b.opened), w.rent(SPACE.opened) + 2n * SOL);
    assert.equal(w.lamports(b.bidder), START - w.rent(SPACE.opened) - 2n * SOL);
  }
  const open = a.state();
  assert.deepEqual([open.highest, open.second, open.leader, open.opened_count], [high.amount, mid.amount, high.bidder.publicKey.toBase58(), 3n]);

  a.toSettle();
  const prize = w.tokenAccount(high.bidder);
  const [settled] = w.ok(a.settleIx(high, prize)); // signed by the fee payer only
  assert.equal(settled.event, 'AuctionSettled');
  assert.deepEqual([settled.price, settled.refund, settled.tokens], [mid.amount, 2n * SOL - mid.amount, 1000n]);
  assert.equal(w.tokens(prize), 1000n);
  assert.equal(w.lamports(high.bidder), START - mid.amount);
  assert.equal(w.lamports(w.seller), START - auctionRent + mid.amount);
  assert(!w.exists(a.vault) && !w.exists(high.opened));

  w.ok(a.refundIx(low));
  w.ok(a.refundIx(mid));
  assert.equal(w.lamports(low.bidder), START);
  assert.equal(w.lamports(mid.bidder), START);
  assert.equal(w.lamports(a.address), auctionRent);
  assert.equal(a.state().status, 'Settled');
});

test('losers can be refunded before anyone settles', () => {
  const w = new World();
  const a = w.auction();
  const [win, lose] = a.run(SOL, SOL / 2n);
  w.ok(a.refundIx(lose));
  assert.equal(w.lamports(lose.bidder), START);
  w.ok(a.settleIx(win, w.tokenAccount(win.bidder)));
  assert.equal(w.lamports(win.bidder), START - SOL / 2n);
});

test('tie: the first reveal wins and pays the tied amount', () => {
  const w = new World();
  const a = w.auction();
  const first = a.bid(SOL), second = a.bid(SOL);
  a.commit(second, first); // commit order must not matter
  a.toReveal();
  a.reveal(first, second);
  assert.equal(a.state().leader, first.bidder.publicKey.toBase58());
  assert.equal(a.state().second, SOL);
  a.toSettle();
  w.ok(a.settleIx(first, w.tokenAccount(first.bidder)));
  w.ok(a.refundIx(second));
  assert.equal(w.lamports(first.bidder), START - SOL);
  assert.equal(w.lamports(second.bidder), START);
});

test('single bidder pays the reserve', () => {
  const w = new World();
  const a = w.auction();
  const [only] = a.run(19n * SOL / 10n);
  w.ok(a.settleIx(only, w.tokenAccount(only.bidder)));
  assert.equal(w.lamports(only.bidder), START - SOL / 2n);
  assert.equal(w.lamports(w.seller), START - w.rent(SPACE.auction) + SOL / 2n);
});

test('a bid equal to reserve and deposit pays everything and still settles', () => {
  const w = new World();
  const a = w.auction({ reserve: SOL, deposit: SOL });
  const [only] = a.run(SOL);
  w.ok(a.settleIx(only, w.tokenAccount(only.bidder)));
  assert.equal(w.lamports(only.bidder), START - SOL);
});

test('a below-reserve bid loses and never moves the price', () => {
  const w = new World();
  const a = w.auction();
  const [under, win] = a.run(SOL / 2n - 1n, SOL);
  assert.deepEqual([a.state().second, a.state().opened_count], [0n, 2n]);
  w.ok(a.refundIx(under));
  w.ok(a.settleIx(win, w.tokenAccount(win.bidder)));
  assert.equal(w.lamports(under.bidder), START);
  assert.equal(w.lamports(win.bidder), START - SOL / 2n);
});

test('only below-reserve bids: the seller reclaims, the bidder is refunded', () => {
  const w = new World();
  const a = w.auction();
  const [under] = a.run(1n);
  const [event] = w.ok(a.reclaimIx(), w.seller);
  assert.deepEqual([event.event, event.tokens], ['AuctionReclaimed', 1000n]);
  w.ok(a.refundIx(under));
  assert.equal(w.lamports(under.bidder), START);
  assert.equal(w.tokens(w.sellerTokens), 1_000_000n);
  assert.equal(w.lamports(w.seller), START - w.rent(SPACE.auction));
  assert.equal(a.state().status, 'Reclaimed');
});

test('no bids: the seller reclaims tokens and vault rent', () => {
  const w = new World();
  const a = w.auction();
  a.toSettle();
  w.ok(a.reclaimIx(), w.seller);
  assert.equal(w.tokens(w.sellerTokens), 1_000_000n);
  assert.equal(w.lamports(w.seller), START - w.rent(SPACE.auction));
  assert(!w.exists(a.vault));
});

test('ghost bidder: the bond is locked in the auction PDA, never paid out', () => {
  const w = new World();
  const a = w.auction();
  const ghost = a.bid(SOL), win = a.bid(SOL);
  a.commit(ghost, win);
  a.toReveal();
  a.reveal(win);
  a.toSettle();
  const [event] = w.ok(a.forfeitIx(ghost));
  assert.deepEqual([event.event, event.bond], ['BondForfeited', SOL / 10n]);
  assert.equal(w.lamports(ghost.bidder), START - SOL / 10n);
  assert(!w.exists(ghost.envelope));
  w.ok(a.settleIx(win, w.tokenAccount(win.bidder)));
  assert.equal(w.lamports(a.address), w.rent(SPACE.auction) + SOL / 10n);
  assert.equal(w.lamports(w.seller), START - w.rent(SPACE.auction) + SOL / 2n);
});

test('a bond equal to the deposit returns only the envelope rent', () => {
  const w = new World();
  const a = w.auction({ bond: 2n * SOL });
  const ghost = a.bid(SOL);
  a.commit(ghost);
  a.toSettle();
  w.ok(a.forfeitIx(ghost));
  assert.equal(w.lamports(ghost.bidder), START - 2n * SOL);
  assert.equal(w.lamports(a.address), w.rent(SPACE.auction) + 2n * SOL);
});

test('frozen vault: settle fails, expire refunds the leader, seller reclaims after thaw', () => {
  const w = new World();
  const a = w.auction();
  const [win, lose] = a.run(SOL, 8n * SOL / 10n);
  const prize = w.tokenAccount(win.bidder);
  w.ok(spl.freeze(a.vault, w.mint, w.payer));
  w.rejects(17, a.settleIx(win, prize)); // SPL Token: account frozen
  a.toExpiry();
  const [event] = w.ok(a.expireIx());
  assert.deepEqual([event.event, event.leader], ['AuctionExpired', win.bidder.publicKey.toBase58()]);
  w.ok(a.refundIx(win));
  assert.equal(w.lamports(win.bidder), START); // the full deposit, no price paid
  assert.equal(a.state().status, 'Expired');
  w.rejects(17, a.reclaimIx(), w.seller);
  w.ok(spl.thaw(a.vault, w.mint, w.payer));
  w.ok(a.reclaimIx(), w.seller);
  w.ok(a.refundIx(lose));
  assert.equal(w.lamports(lose.bidder), START);
  assert.equal(w.tokens(w.sellerTokens), 1_000_000n);
  assert.equal(w.lamports(w.seller), START - w.rent(SPACE.auction));
  assert.equal(a.state().status, 'Reclaimed');
});

test('after expire the leader is refunded even if the seller reclaims first', () => {
  const w = new World();
  const a = w.auction();
  const [win, lose] = a.run(SOL, SOL / 2n);
  a.toExpiry();
  w.ok(a.expireIx());
  w.ok(a.reclaimIx(), w.seller);
  w.ok(a.refundIx(win));
  w.ok(a.refundIx(lose));
  assert.equal(w.lamports(win.bidder), START);
  assert.equal(w.lamports(lose.bidder), START);
  assert.equal(w.lamports(a.address), w.rent(SPACE.auction));
});

test('a leader wallet turned into a program cannot trap the seller\'s tokens', () => {
  const w = new World();
  const a = w.auction();
  const [win, lose] = a.run(SOL, SOL / 2n);
  const prize = w.tokenAccount(win.bidder);
  w.turnIntoProgram(win.bidder);
  w.rejects('InvalidAccountData', a.settleIx(win, prize));
  a.toExpiry();
  w.ok(a.expireIx());
  w.ok(a.reclaimIx(), w.seller);
  w.ok(a.refundIx(lose));
  assert.equal(w.tokens(w.sellerTokens), 1_000_000n);
  assert.equal(w.lamports(w.seller), START - w.rent(SPACE.auction));
  assert.equal(w.lamports(lose.bidder), START);
  // The attack costs the attacker the whole deposit.
  w.rejects('InvalidAccountData', a.refundIx(win));
  assert.equal(w.lamports(win.opened), w.rent(SPACE.opened) + 2n * SOL);
});

test('a seller wallet turned into a program cannot trap the bidders\' deposits', () => {
  const w = new World();
  const a = w.auction();
  const [win, lose] = a.run(SOL, SOL / 2n);
  w.turnIntoProgram(w.seller);
  w.rejects('InvalidAccountData', a.settleIx(win, w.tokenAccount(win.bidder)));
  w.ok(a.refundIx(lose));
  a.toExpiry();
  w.ok(a.expireIx());
  w.ok(a.refundIx(win));
  assert.equal(w.lamports(win.bidder), START);
  assert.equal(w.lamports(lose.bidder), START);
});

test('settle still works after grace_end while nobody has expired the auction', () => {
  const w = new World();
  const a = w.auction();
  const [win] = a.run(SOL);
  a.toExpiry();
  w.ok(a.settleIx(win, w.tokenAccount(win.bidder)));
  assert.equal(a.state().status, 'Settled');
});

test('extra tokens sent to the vault cannot block settle or reclaim', () => {
  const w = new World();
  const sold = w.auction(), unsold = w.auction();
  const [win] = sold.run(SOL);
  w.ok(spl.transfer(w.sellerTokens, sold.vault, w.seller, 1n), w.seller);
  w.ok(spl.transfer(w.sellerTokens, unsold.vault, w.seller, 7n), w.seller);
  const prize = w.tokenAccount(win.bidder);
  w.ok(sold.settleIx(win, prize));
  assert.equal(w.tokens(prize), 1001n);
  w.ok(unsold.reclaimIx(), w.seller);
  assert.equal(w.tokens(w.sellerTokens), 1_000_000n - 1001n);
  assert(!w.exists(sold.vault) && !w.exists(unsold.vault));
});

test('prefunding the commitment or envelope address cannot block a bid', () => {
  const w = new World();
  const a = w.auction();
  const small = a.bid(SOL), large = a.bid(9n * SOL / 10n);
  const dust = w.rent(0), gift = w.rent(SPACE.opened) + 12345n;
  w.fund(small.opened, dust); // less than the account needs
  w.fund(large.opened, gift); // more than the account needs
  w.fund(small.envelope, dust);
  a.commit(small, large);
  a.toReveal();
  a.reveal(small, large);
  a.toSettle();
  w.ok(a.settleIx(small, w.tokenAccount(small.bidder)));
  w.ok(a.refundIx(large));
  // The donations end up with the bidders. Nobody loses a lamport.
  assert.equal(w.lamports(small.bidder), START - 9n * SOL / 10n + 2n * dust);
  assert.equal(w.lamports(large.bidder), START + gift);
});

test('phase edges: the last slot of each phase is still inside it', () => {
  const w = new World();
  const a = w.auction({ commit_slots: 1n, reveal_slots: 1n, grace_slots: 1n });
  const b = a.bid(SOL);
  w.warp(a.commitEnd);
  a.commit(b);
  w.rejects(1029, a.revealIx(b), b.bidder);
  w.warp(a.revealEnd);
  a.reveal(b);
  w.rejects(1032, a.settleIx(b, w.tokenAccount(b.bidder)));
  w.warp(a.graceEnd);
  w.rejects(1033, a.expireIx());
  w.warp(a.graceEnd + 1n);
  w.ok(a.expireIx());
  w.ok(a.refundIx(b));
  assert.equal(w.lamports(b.bidder), START);
});

test('longest allowed phases are accepted', () => {
  const w = new World();
  const a = w.auction({ commit_slots: 1_512_000n, reveal_slots: 1_512_000n, grace_slots: 1_512_000n });
  assert.equal(a.graceEnd, w.slot() + 3n * 1_512_000n);
});
