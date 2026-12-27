// Minimal client for the Yufti program. Instruction bytes, account order, PDAs
// and error names all come from the IDL that `qora build` generates.
import { readFileSync } from 'node:fs';
import web3 from '@solana/web3.js';

const { PublicKey, SystemProgram, TransactionInstruction } = web3;

export const IDL = JSON.parse(readFileSync(new URL('../idl/yufti.json', import.meta.url), 'utf8'));
export const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const ATA_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const SYSTEM_PROGRAM = SystemProgram.programId;

export const ERRORS = Object.fromEntries(
  IDL.enums.filter(e => e.error).flatMap(e => e.variants.map((name, i) => [name, e.errorBase + i])),
);

const key = value => value?.publicKey ?? (value instanceof PublicKey ? value : new PublicKey(value));

function encode(type, value) {
  const int = /^u(8|16|32|64)$/.exec(type);
  if (int) {
    const size = Number(int[1]) / 8;
    let n = BigInt(value);
    if (n < 0n || n >= 1n << BigInt(size * 8)) throw new RangeError(`${value} does not fit ${type}`);
    const out = Buffer.alloc(size);
    for (let i = 0; i < size; i++, n >>= 8n) out[i] = Number(n & 255n);
    return out;
  }
  if (type === 'Address') return key(value).toBuffer();
  const bytes = /^Bytes<(\d+)>$/.exec(type);
  if (bytes) {
    if (value.length !== Number(bytes[1])) throw new RangeError(`Expected ${bytes[1]} bytes`);
    return Buffer.from(value);
  }
  throw new TypeError(`Unsupported type ${type}`);
}

function decodeRecord(record, data) {
  let offset = 0;
  const out = {};
  for (const field of record.fields) {
    const variants = IDL.enums.find(e => e.name === field.type)?.variants;
    const size = field.type === 'Address' ? 32 : variants ? 1 : Number(field.type.slice(1)) / 8;
    const raw = data.subarray(offset, offset + size);
    if (field.type === 'Address') out[field.name] = new PublicKey(raw).toBase58();
    else {
      let n = 0n;
      for (let i = size - 1; i >= 0; i--) n = (n << 8n) | BigInt(raw[i]);
      out[field.name] = variants ? variants[Number(n)] : n;
    }
    offset += size;
  }
  if (offset !== data.length) throw new Error(`${record.name}: unexpected length ${data.length}`);
  return out;
}

export function decodeAccount(name, data) {
  const bytes = Buffer.from(data);
  const record = IDL.records.find(r => r.kind === 'account' && r.name === name);
  if (!bytes.subarray(0, 8).equals(Buffer.from(record.discriminator))) throw new Error(`Not a ${name} account`);
  return decodeRecord(record, bytes.subarray(8));
}

export function decodeEvents(logs) {
  return logs.filter(l => l.startsWith('Program data: ')).flatMap(line => {
    const bytes = Buffer.from(line.slice('Program data: '.length), 'base64');
    const record = IDL.records.find(r => r.kind === 'event' && Buffer.from(r.discriminator).equals(bytes.subarray(0, 8)));
    return record ? [{ event: record.name, ...decodeRecord(record, bytes.subarray(8)) }] : [];
  });
}

export class Yufti {
  constructor(programId) { this.programId = key(programId); }

  pda(...seeds) { return PublicKey.findProgramAddressSync(seeds, this.programId)[0]; }
  auction(seller, id) { return this.pda(Buffer.from('auction'), key(seller).toBuffer(), encode('u64', id)); }
  envelope(auction, bidder) { return this.pda(Buffer.from('envelope'), key(auction).toBuffer(), key(bidder).toBuffer()); }
  /** The seal. The same derivation is what Qora repeats on-chain at reveal. */
  commitment(auction, bidder, amount, salt) {
    return this.pda(Buffer.from('bid'), key(auction).toBuffer(), key(bidder).toBuffer(), encode('u64', amount), encode('Bytes<32>', salt));
  }

  /**
   * Builds any instruction. PDAs are derived from the IDL seeds and program
   * accounts are filled in; anything passed in `accounts` wins, which is how the
   * tests send hostile account lists.
   */
  instruction(name, args, accounts = {}) {
    const ix = IDL.instructions.find(i => i.name === name);
    if (!ix) throw new Error(`Unknown instruction ${name}`);
    const values = { token_id: TOKEN_PROGRAM, ...args };
    const resolved = {};
    for (const p of ix.params.filter(p => p.isAccount)) {
      if (accounts[p.name]) resolved[p.name] = key(accounts[p.name]);
      else if (p.type === 'SystemProgram') resolved[p.name] = SYSTEM_PROGRAM;
      else if (p.type === 'Program') resolved[p.name] = key(values.token_id);
    }
    for (const p of ix.params.filter(p => p.isAccount && !resolved[p.name])) {
      if (!p.constraints.seeds) throw new Error(`${name}: missing account ${p.name}`);
      resolved[p.name] = this.pda(...p.constraints.seeds.map(seed => {
        if (seed.kind === 'literal') return Buffer.from(seed.value);
        if (seed.kind === 'key') return resolved[seed.account].toBuffer();
        return encode(ix.params.find(q => q.name === seed.name).type, values[seed.name]);
      }));
    }
    const data = [Buffer.from(ix.discriminator)];
    for (const p of ix.params.filter(p => !p.isAccount)) {
      if (values[p.name] === undefined) throw new Error(`${name}: missing argument ${p.name}`);
      data.push(encode(p.type, values[p.name]));
    }
    return new TransactionInstruction({
      programId: this.programId,
      data: Buffer.concat(data),
      keys: ix.params.filter(p => p.isAccount).map(p => ({ pubkey: resolved[p.name], isSigner: p.isSigner, isWritable: p.isWritable })),
    });
  }
}

// ---- The few classic SPL Token instructions the tests and Devnet run need. ----

const w = pubkey => ({ pubkey: key(pubkey), isSigner: false, isWritable: true });
const r = pubkey => ({ pubkey: key(pubkey), isSigner: false, isWritable: false });
const s = pubkey => ({ pubkey: key(pubkey), isSigner: true, isWritable: false });
const tokenIx = (keys, ...data) => new TransactionInstruction({ programId: TOKEN_PROGRAM, keys, data: Buffer.concat(data.map(d => Buffer.from(d))) });

export const spl = {
  MINT_SPACE: 82,
  ACCOUNT_SPACE: 165,
  create: (payer, account, space, lamports) => SystemProgram.createAccount({ fromPubkey: key(payer), newAccountPubkey: key(account), space, lamports: Number(lamports), programId: TOKEN_PROGRAM }),
  initMint: (mint, decimals, authority, freeze) => tokenIx([w(mint)], [20, decimals], key(authority).toBuffer(), freeze ? [1] : [0], freeze ? key(freeze).toBuffer() : []),
  initAccount: (account, mint, owner) => tokenIx([w(account), r(mint)], [18], key(owner).toBuffer()),
  mintTo: (mint, to, authority, amount) => tokenIx([w(mint), w(to), s(authority)], [7], encode('u64', amount)),
  transfer: (from, to, authority, amount) => tokenIx([w(from), w(to), s(authority)], [3], encode('u64', amount)),
  freeze: (account, mint, authority) => tokenIx([w(account), r(mint), s(authority)], [10]),
  thaw: (account, mint, authority) => tokenIx([w(account), r(mint), s(authority)], [11]),
  amount: data => Buffer.from(data).readBigUInt64LE(64),
  ata: (owner, mint) => PublicKey.findProgramAddressSync([key(owner).toBuffer(), TOKEN_PROGRAM.toBuffer(), key(mint).toBuffer()], ATA_PROGRAM)[0],
  createAta: (payer, owner, mint) => new TransactionInstruction({
    programId: ATA_PROGRAM,
    data: Buffer.from([1]),
    keys: [{ pubkey: key(payer), isSigner: true, isWritable: true }, w(spl.ata(owner, mint)), r(owner), r(mint), r(SYSTEM_PROGRAM), r(TOKEN_PROGRAM)],
  }),
};
