// Random auctions through the real binary, compared with a separate reference
// model of a second-price auction. Reproduce a failure with YUFTI_SEED=<seed>.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SOL, START, SPACE, World } from './world.mjs';

const seed = Number(process.env.YUFTI_SEED ?? 20261230);
function rng(state) { // mulberry32: test data only
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Sort-based model. Shares no code or structure with main.qora. */
function model(revealed, reserve) {
  const valid = revealed.map((b, order) => ({ ...b, order })).filter(b => b.amount >= reserve)
    .sort((x, y) => (x.amount === y.amount ? x.order - y.order : x.amount > y.amount ? -1 : 1));
  if (valid.length === 0) return null;
  const runnerUp = valid[1]?.amount ?? 0n;
  return { index: valid[0].index, price: runnerUp > reserve ? runnerUp : reserve };
}

test(`40 random auctions match the reference model (seed ${seed})`, () => {
  const random = rng(seed), pick = n => Math.floor(random() * n);
  const seen = { won: 0, reclaimed: 0, ghosts: 0, ties: 0 };
  let peak = 0;
  for (let round = 0; round < 40; round++) {
    const w = new World();
    const a = w.auction({ reserve: BigInt(1 + pick(5)) * SOL / 10n, deposit: SOL, bond: BigInt(1 + pick(10)) * SOL / 10n });
    const { reserve, bond } = a.params;
    // Few distinct values on purpose, so ties and below-reserve bids are common.
    const bids = Array.from({ length: pick(6) }, (_, index) => ({ ...a.bid(BigInt(1 + pick(10)) * SOL / 10n), index, ghost: random() < 0.2 }));
    a.commit(...bids);
    a.toReveal();
    const revealed = bids.filter(b => !b.ghost).sort(() => random() - 0.5);
    for (const b of revealed) { a.reveal(b); peak = Math.max(peak, w.lastUnits); }
    a.toSettle();
    const expected = model(revealed, reserve);
    if (new Set(revealed.map(b => b.amount)).size < revealed.length) seen.ties++;

    for (const b of bids.filter(b => b.ghost)) { w.ok(a.forfeitIx(b)); seen.ghosts++; }
    if (expected) {
      const winner = bids[expected.index];
      const prize = w.tokenAccount(winner.bidder);
      w.ok(a.settleIx(winner, prize));
      peak = Math.max(peak, w.lastUnits);
      assert.equal(w.tokens(prize), 1000n);
      seen.won++;
    } else {
      w.ok(a.reclaimIx(), w.seller);
      assert.equal(w.tokens(w.sellerTokens), 1_000_000n);
      seen.reclaimed++;
    }
    for (const b of revealed.filter(b => b.index !== expected?.index)) w.ok(a.openedIx('refund_loser', b));

    // Every lamport is accounted for, per wallet and in total.
    const ghosts = BigInt(bids.filter(b => b.ghost).length);
    for (const b of bids) {
      const paid = b.ghost ? bond : b.index === expected?.index ? expected.price : 0n;
      assert.equal(w.lamports(b.bidder), START - paid, `round ${round}, bidder ${b.index}`);
    }
    assert.equal(w.lamports(w.seller), START - w.rent(SPACE.auction) + (expected?.price ?? 0n));
    assert.equal(w.lamports(a.address), w.rent(SPACE.auction) + ghosts * bond);
  }
  assert(seen.won > 0 && seen.reclaimed > 0 && seen.ghosts > 0 && seen.ties > 0, 'the sample must cover every outcome');
  assert(peak < 200_000, 'must fit the default compute budget');
  console.log(`  coverage ${JSON.stringify(seen)}, peak ${peak} CU for reveal/settle`);
});
