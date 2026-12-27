import { newSalt, parseSol, seal, toHex } from './seal.js';

const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const sol = lamports => {
  const n = BigInt(lamports), fraction = String(n % 1_000_000_000n).padStart(9, '0').replace(/0+$/, '');
  return `${n / 1_000_000_000n}${fraction && `.${fraction}`}`;
};
const title = name => name[0].toUpperCase() + name.slice(1);
const explorer = (kind, id) => `https://explorer.solana.com/${kind}/${id}?cluster=devnet`;
const link = (text, kind, id) => el('a', { href: explorer(kind, id), target: '_blank', rel: 'noopener', textContent: text });

let programId;

function replay(data) {
  const auction = data.auctions.full;
  const inAuction = data.transactions.filter(t => t.auction === 'full');
  const event = (name, address) => inAuction.find(t => t.events?.some(e => e.event === name && (!address || e.bidder === address)));
  const copy = auction.bids.find(b => b.copied);
  // Envelopes open in the order the chain recorded. The copy never opens.
  const reveals = inAuction.filter(t => t.events?.[0]?.event === 'BidOpened');
  const refused = inAuction.find(t => t.result === 'rejected' && t.label.startsWith('dayo replays'));
  const steps = [...reveals.map(t => ({ tx: t, opened: t.events[0] })), { tx: refused, refused: true }];
  const nameOf = Object.fromEntries(Object.entries(data.actors).map(([name, address]) => [address, name]));

  $('intro').textContent = 'These envelopes held real bids on Solana Devnet. Open them in the order the chain did.';
  $('terms').textContent = `Reserve ${sol(auction.reserve)} SOL. Every bidder locked the same ${sol(auction.deposit)} SOL deposit, so the deposits gave nothing away.`;

  const items = {};
  for (const bid of auction.bids) {
    const envelope = el('div', { className: 'envelope', ariaHidden: 'true' },
      el('div', { className: 'back' }), el('div', { className: 'card' }), el('div', { className: 'front' }), el('div', { className: 'flap' }), el('div', { className: 'wax' }));
    const commit = event('BidSealed', data.actors[bid.bidder]);
    const note = el('p', { className: 'note' });
    items[bid.bidder] = { bid, commit, note, envelope, item: el('li', { className: 'bid' }, envelope, el('p', { className: 'who', textContent: title(bid.bidder) }), note) };
    $('envelopes').append(items[bid.bidder].item);
  }

  let step = 0;
  function reset() {
    step = 0;
    for (const { item, envelope, note, commit } of Object.values(items)) {
      item.className = 'bid';
      envelope.className = 'envelope';
      note.replaceChildren('Sealed. ', link('Commit', 'tx', commit.signature));
    }
    $('status').textContent = 'Four sealed bids. Until they are opened, the chain shows four commitments and four equal deposits.';
    $('next').textContent = 'Open the first envelope';
    $('next').hidden = false;
    $('reset').hidden = $('result').hidden = true;
  }
  function advance() {
    const { tx, opened, refused: denied } = steps[step++];
    if (denied) {
      const { envelope, note } = items[copy.bidder];
      envelope.classList.add('refused');
      note.replaceChildren(`Copied ${title(copy.copied)}'s seal. `, link('Refused', 'tx', tx.signature));
      $('status').textContent = `${title(copy.bidder)} copied ${title(copy.copied)}'s commitment, then replayed the revealed amount and salt. The seal includes the bidder's address, so the program answered ${tx.error.name}. The ${sol(auction.bond)} SOL bond is gone.`;
    } else {
      const name = nameOf[opened.bidder];
      const { envelope, note } = items[name];
      envelope.classList.add('open');
      envelope.querySelector('.card').replaceChildren(sol(opened.amount), el('small', { textContent: 'SOL' }));
      note.replaceChildren(`Bid ${sol(opened.amount)} SOL. `, link('Reveal', 'tx', tx.signature));
      for (const other of Object.values(items)) other.item.classList.remove('leading');
      items[nameOf[opened.leader]].item.classList.add('leading');
      $('status').textContent = opened.second === '0'
        ? `${title(name)} opens at ${sol(opened.amount)} SOL.`
        : `${title(name)} bid ${sol(opened.amount)} SOL. ${title(nameOf[opened.leader])} leads, and the second price is now ${sol(opened.second)} SOL.`;
    }
    if (step < steps.length) $('next').textContent = 'Open the next envelope';
    else {
      $('next').textContent = 'Settle the auction';
      $('next').onclick = settle;
    }
  }
  function settle() {
    const tx = event('AuctionSettled');
    const s = tx.events.find(e => e.event === 'AuctionSettled');
    const winner = nameOf[s.winner];
    items[winner].item.className = 'bid winner';
    const row = (label, value, key) => el('tr', { className: key ? 'key' : '' }, el('th', { scope: 'row', textContent: label }), el('td', { textContent: value }));
    $('result').replaceChildren(
      el('h3', { textContent: `${title(winner)} bid ${sol(s.highest)} SOL and paid ${sol(s.price)} SOL.` }),
      el('table', { className: 'sum' }, el('tbody', {}, row('Deposit locked', `${sol(auction.deposit)} SOL`), row('Price, the second-highest bid', `${sol(s.price)} SOL`, true), row('Returned to the winner', `${sol(s.refund)} SOL`), row('Tokens received', s.tokens))),
      el('p', {}, link('Settlement on Solana Explorer', 'tx', tx.signature)),
      el('p', {}, link('Auction account on Solana Explorer', 'address', auction.address)));
    $('result').hidden = $('reset').hidden = false;
    $('next').hidden = true;
    $('next').onclick = advance;
    $('status').textContent = 'Anyone could send the settlement. The program decides who gets what.';
    $('reset').focus({ preventScroll: true });
    $('result').scrollIntoView({ block: 'nearest' });
  }
  $('next').onclick = advance;
  $('reset').onclick = () => { reset(); $('next').focus({ preventScroll: true }); };
  reset();
  $('replay').hidden = false;

  for (const t of data.transactions.filter(t => t.result === 'rejected'))
    $('rejections').append(el('li', {}, link(t.label.replace(/^dayo/, 'Dayo'), 'tx', t.signature), el('code', { textContent: t.error.code ? `${t.error.name} (${t.error.code})` : t.error.name })));
  $('refused').hidden = false;
  $('proof').replaceChildren('Program ', link(data.programId, 'address', data.programId), '.');
  $('auction').value = auction.address;
}

$('form').addEventListener('submit', async e => {
  e.preventDefault();
  $('error').textContent = '';
  $('sealed').hidden = true;
  $('saved').textContent = '';
  try {
    if (!programId) throw new Error('The program ID could not be loaded. Reload the page');
    const [auction, bidder, amount] = ['auction', 'bidder', 'amount'].map(id => $(id).value.trim());
    if (!auction || !bidder || !amount) throw new Error('Fill in all three fields');
    const lamports = parseSol(amount), salt = newSalt();
    const commitment = await seal({ programId, auction, bidder, lamports, salt });
    const secret = { programId, auction, bidder, lamports: String(lamports), salt: toHex(salt), commitment };
    $('out-salt').textContent = secret.salt;
    $('out-amount').textContent = `${lamports} lamports`;
    $('out-commitment').textContent = commitment;
    $('copy').onclick = async () => {
      try { await navigator.clipboard.writeText(secret.salt); $('saved').textContent = 'Salt copied. Paste it somewhere safe now.'; }
      catch { $('saved').textContent = 'Copying was blocked. Select the salt and copy it by hand.'; }
    };
    $('save').onclick = () => {
      const url = URL.createObjectURL(new Blob([`${JSON.stringify(secret, null, 2)}\n`], { type: 'application/json' }));
      el('a', { href: url, download: `yufti-secret-${commitment.slice(0, 8)}.json` }).click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      $('saved').textContent = 'Secret file downloaded. Check that you can open it before you commit.';
    };
    $('sealed').hidden = false;
    $('sealed').scrollIntoView({ block: 'nearest' });
  } catch (error) { $('error').textContent = `${error.message}.`; }
});

try {
  const response = await fetch('../evidence/devnet.json');
  if (!response.ok) throw new Error(String(response.status));
  const data = await response.json();
  programId = data.programId;
  replay(data);
} catch {
  $('intro').textContent = 'The recorded auction could not be loaded. Serve the repository root over HTTP, then open /web/.';
}
