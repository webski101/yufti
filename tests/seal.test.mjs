// The browser's dependency-free derivation must agree with web3.js, which the
// VM tests show agrees with the program.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import web3 from '@solana/web3.js';
import { Yufti } from '../lib/yufti.mjs';
import { base58Decode, base58Encode, isOnCurve, newSalt, parseSol, seal } from '../web/seal.js';

const { Keypair, PublicKey } = web3;
const address = () => Keypair.generate().publicKey;

test('browser commitments equal web3.js commitments', async () => {
  for (let i = 0; i < 100; i++) {
    const [programId, auction, bidder, salt] = [address(), address(), address(), newSalt()];
    const lamports = i === 0 ? 1n : i === 1 ? (1n << 64n) - 1n : randomBytes(8).readBigUInt64LE() || 1n;
    assert.equal(
      await seal({ programId: programId.toBase58(), auction: auction.toBase58(), bidder: bidder.toBase58(), lamports, salt }),
      new Yufti(programId).commitment(auction, bidder, lamports, salt).toBase58(),
    );
  }
});

test('curve check and base58 equal web3.js on random and edge inputs', () => {
  const edge = [new Uint8Array(32), Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? 1 : 0)), new Uint8Array(32).fill(255)];
  for (const bytes of [...edge, ...Array.from({ length: 300 }, () => new Uint8Array(randomBytes(32)))]) {
    assert.equal(isOnCurve(bytes), PublicKey.isOnCurve(bytes), Buffer.from(bytes).toString('hex'));
    assert.equal(base58Encode(bytes), new PublicKey(bytes).toBase58());
    assert.deepEqual(base58Decode(base58Encode(bytes)), bytes);
  }
});

test('SOL amounts are parsed exactly', () => {
  assert.equal(parseSol('0.018'), 18_000_000n);
  assert.equal(parseSol('1.000000001'), 1_000_000_001n);
  assert.equal(parseSol('9007199.254740993'), 9_007_199_254_740_993n);
  for (const bad of ['', '.5', '1.', '-1', '1e3', '1.0000000001', '0x10', '1,5']) assert.throws(() => parseSol(bad));
});
