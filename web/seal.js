// Derives a Yufti commitment in the browser. No dependencies, no network.
// commitment = PDA of ["bid", auction, bidder, amount (u64 LE), salt], which is
// what the program re-derives on-chain when the bid is revealed.
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const P = 2n ** 255n - 19n;
const D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;
const encoder = new TextEncoder();

export function base58Decode(text) {
  let n = 0n;
  for (const c of text) {
    const digit = ALPHABET.indexOf(c);
    if (digit < 0) throw new Error('Not a base58 address');
    n = n * 58n + BigInt(digit);
  }
  const bytes = [];
  for (; n > 0n; n >>= 8n) bytes.unshift(Number(n & 255n));
  const zeros = /^1*/.exec(text)[0].length;
  return Uint8Array.from([...new Array(zeros).fill(0), ...bytes]);
}
export function base58Encode(bytes) {
  let n = bytes.reduce((acc, b) => (acc << 8n) | BigInt(b), 0n), out = '';
  for (; n > 0n; n /= 58n) out = ALPHABET[Number(n % 58n)] + out;
  for (const b of bytes) { if (b !== 0) break; out = `1${out}`; }
  return out;
}
export function parseAddress(text) {
  const bytes = base58Decode(text.trim());
  if (bytes.length !== 32) throw new Error('An address is 32 bytes');
  return bytes;
}
export const toHex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

function power(base, exponent) {
  let result = 1n;
  for (base %= P; exponent > 0n; exponent >>= 1n, base = base * base % P) if (exponent & 1n) result = result * base % P;
  return result;
}
/** True if the bytes decompress to an Ed25519 point. PDAs must not. */
export function isOnCurve(bytes) {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(bytes[i]);
  const sign = y >> 255n;
  y &= (1n << 255n) - 1n;
  if (y >= P) return false; // non-canonical, as in web3.js
  const y2 = y * y % P;
  // x^2 = (y^2 - 1) / (d*y^2 + 1) must be a square. The denominator is never 0.
  const x2 = (y2 - 1n + P) * power(D * y2 + 1n, P - 2n) % P;
  if (x2 === 0n) return sign === 0n;
  return power(x2, (P - 1n) / 2n) === 1n;
}

async function sha256(parts) {
  const data = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { data.set(part, at); at += part.length; }
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}
export async function findProgramAddress(seeds, programId) {
  for (let bump = 255; bump >= 0; bump--) {
    const hash = await sha256([...seeds, Uint8Array.of(bump), programId, encoder.encode('ProgramDerivedAddress')]);
    if (!isOnCurve(hash)) return { address: hash, bump };
  }
  throw new Error('No valid address for these seeds');
}

export const newSalt = () => crypto.getRandomValues(new Uint8Array(32));

export async function seal({ programId, auction, bidder, lamports, salt }) {
  if (lamports <= 0n || lamports >= 1n << 64n) throw new Error('Amount out of range');
  if (salt.length !== 32) throw new Error('A salt is 32 bytes');
  const amount = new Uint8Array(8);
  new DataView(amount.buffer).setBigUint64(0, lamports, true);
  const { address } = await findProgramAddress([encoder.encode('bid'), parseAddress(auction), parseAddress(bidder), amount, salt], parseAddress(programId));
  return base58Encode(address);
}

/** "0.018" -> 18000000n, without ever going through a float. */
export function parseSol(text) {
  const match = /^(\d{1,10})(?:\.(\d{1,9}))?$/.exec(text.trim());
  if (!match) throw new Error('Enter an amount in SOL, with at most 9 decimals');
  return BigInt(match[1]) * 1_000_000_000n + BigInt((match[2] ?? '').padEnd(9, '0'));
}
