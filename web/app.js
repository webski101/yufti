import { base58Decode, newSalt, parseSol, seal, toHex } from './seal.js';

const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const svg = (tag, attrs, ...children) => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  node.append(...children);
  return node;
};
const sol = lamports => {
  const n = BigInt(lamports), fraction = String(n % 1_000_000_000n).padStart(9, '0').replace(/0+$/, '');
  return `${n / 1_000_000_000n}${fraction && `.${fraction}`}`;
};
const title = text => text[0].toUpperCase() + text.slice(1);
const short = address => `${address.slice(0, 4)}…${address.slice(-4)}`;
const explorer = (kind, id) => `https://explorer.solana.com/${kind}/${id}?cluster=devnet`;
const link = (kind, id, ...children) => el('a', { href: explorer(kind, id), target: '_blank', rel: 'noopener' }, ...children);
const icon = d => svg('svg', { viewBox: '0 0 20 20' }, svg('path', { d }));
const LOCK = 'M5 9h10v7.5H5zM7 9V6.5a3 3 0 0 1 6 0V9', CROSS = 'M5.5 5.5l9 9M14.5 5.5l-9 9';

// A symmetric 5x5 picture of an address, so the same wallet always looks the same.
function identicon(address) {
  const bytes = base58Decode(address), hue = (bytes[0] * 256 + bytes[1]) % 360;
  const art = svg('svg', { viewBox: '-1 -1 7 7', class: 'id', 'aria-hidden': 'true', fill: `hsl(${hue} 60% 72%)` });
  for (let y = 0; y < 5; y++) for (let x = 0; x < 3; x++) {
    if (bytes[2 + y * 3 + x] < 118) continue;
    for (const px of new Set([x, 4 - x])) art.append(svg('rect', { x: px, y, width: 1.02, height: 1.02 }));
  }
  return art;
}

let data, lots, lot, step = 0, timer, onlyRejected = false, columns = {};

function prepare(key) {
  const auction = data.auctions[key];
  const steps = data.transactions.filter(t => t.auction === key).map(t => ({ ...t, event: t.events?.[0] }));
  const lastSeal = steps.reduce((last, t, i) => t.event?.event === 'BidSealed' ? i : last, 0);
  return { key, auction, steps, lastSeal };
}

// Everything on screen is derived from the transactions up to and including one step.
function stateAt({ auction, steps }, index) {
  const names = Object.fromEntries(Object.entries(data.actors).map(([name, address]) => [address, name]));
  const deposit = BigInt(auction.deposit), bond = BigInt(auction.bond), reserve = BigInt(auction.reserve);
  const s = { bids: {}, highest: 0n, second: 0n, leader: null, held: 0n, price: null, result: null };
  for (const { event: e, result, label } of steps.slice(0, index + 1)) {
    if (result === 'rejected') {
      const copier = auction.bids.find(b => b.copied);
      if (copier && label.startsWith(`${copier.bidder} replays`)) s.bids[copier.bidder].refused = true;
      continue;
    }
    const who = names[e.bidder];
    if (e.event === 'BidSealed') { s.bids[who] = { commitment: e.commitment }; s.held += deposit; }
    if (e.event === 'BidOpened') {
      s.bids[who].amount = BigInt(e.amount);
      s.highest = BigInt(e.highest); s.second = BigInt(e.second);
      s.leader = names[e.leader] === auction.seller ? null : names[e.leader];
      s.price = s.leader ? (s.second > reserve ? s.second : reserve) : null;
    }
    if (e.event === 'AuctionSettled') { s.result = 'sold'; s.price = BigInt(e.price); s.refund = BigInt(e.refund); s.held -= deposit; }
    if (e.event === 'AuctionReclaimed') s.result = 'unsold';
    if (e.event === 'BidRefunded') { s.bids[who].refunded = true; s.held -= deposit; }
    if (e.event === 'BondForfeited') { s.bids[who].forfeited = true; s.held -= deposit - bond; }
  }
  return s;
}

function headline(t, s) {
  const { auction } = lot, e = t.event;
  if (t.result === 'rejected') return [`Rejected: ${title(t.label)}`, 'bad'];
  const who = e.bidder && title(Object.entries(data.actors).find(([, address]) => address === e.bidder)[0]);
  switch (e.event) {
    case 'AuctionCreated': return [`${Number(auction.item_amount).toLocaleString('en')} tokens go up for sale`, 'idle'];
    case 'BidSealed': {
      const n = Object.keys(s.bids).length, copied = auction.bids.find(b => title(b.bidder) === who)?.copied;
      if (copied) return [`${who} copies ${title(copied)}'s seal. ${n} bids, all unreadable`, 'idle'];
      return [n === 1 ? `${who} seals a bid. Nobody can read it` : `${who} seals a bid. ${n} bids, all unreadable`, 'idle'];
    }
    case 'BidOpened':
      if (BigInt(e.amount) < BigInt(auction.reserve)) return [`${who} opens at ${sol(e.amount)} SOL, below the reserve`, ''];
      return [`${who} opens at ${sol(e.amount)} SOL${title(s.leader) === who ? ' and leads' : `. ${title(s.leader)} still leads`}`, ''];
    case 'AuctionSettled': return [`${title(s.leader)} wins. Bid ${sol(e.highest)}, pays ${sol(e.price)} SOL`, 'done'];
    case 'AuctionReclaimed': return ['No valid bid. The seller takes the tokens back', 'done'];
    case 'BidRefunded': return [`${who} gets the full ${sol(e.deposit)} SOL deposit back`, 'done'];
    case 'BondForfeited': return [`${who} never opened a bid and loses the ${sol(e.bond)} SOL bond`, 'done'];
  }
}

function clock(t, s) {
  if (s.result) return s.result === 'sold' ? 'Sold' : 'No sale';
  const left = Number(lot.auction.commit_end) - t.slot, rest = Number(lot.auction.reveal_end) - t.slot;
  return left >= 0 ? `Sealing, ${left} slots left` : rest >= 0 ? `Opening, ${rest} slots left` : 'Ready to settle';
}

function buildChart() {
  const { auction, steps } = lot, top = Number(auction.deposit);
  const at = lamports => `${Number(lamports) / top * 100}%`;
  const plot = $('plot');
  plot.replaceChildren();
  for (let i = 0; i <= 4; i++) {
    const value = BigInt(auction.deposit) * BigInt(i) / 4n;
    const line = el('div', { className: 'grid' }), tick = el('span', { className: 'tick', textContent: sol(value) });
    line.style.bottom = tick.style.bottom = at(value);
    plot.append(line, tick);
  }
  const bars = el('div', { className: 'bars' });
  $('xaxis').replaceChildren();
  columns = {};
  for (const bidder of steps.filter(t => t.event?.event === 'BidSealed').map(t => t.event)) {
    const name = Object.entries(data.actors).find(([, address]) => address === bidder.bidder)[0];
    const mark = el('i'), cipher = el('div', { className: 'cipher', ariaHidden: 'true' }, bidder.commitment.repeat(40), mark);
    const value = el('b'), fill = el('div', { className: 'fill' }, el('s'), value);
    const slot = el('div', { className: 'slot' }, cipher, fill), note = el('small');
    bars.append(slot);
    $('xaxis').append(el('div', {}, identicon(bidder.bidder), el('b', { textContent: title(name) }), note));
    columns[name] = { slot, mark, value, note };
  }
  const reserve = el('div', { className: 'rule' }, el('span', { textContent: sol(auction.reserve) }));
  reserve.style.bottom = at(auction.reserve);
  const price = el('div', { className: 'rule price off' }, el('span'));
  plot.append(bars, reserve, price);
  Object.assign(columns, { [Symbol.for('rules')]: { reserve, price, at } });

  $('ticks').replaceChildren(...steps.map((t, i) => {
    const tick = el('i');
    tick.style.left = `calc(7px + (100% - 14px) * ${i / (steps.length - 1)})`;
    return tick;
  }));
  $('range').max = steps.length - 1;
}

function render() {
  const { auction, steps } = lot, t = steps[step], s = stateAt(lot, step);
  const { reserve, price, at } = columns[Symbol.for('rules')];
  const [text, tone] = headline(t, s);
  $('headline').textContent = text;
  $('banner').className = tone;
  $('clock').textContent = t.result === 'rejected' ? t.error.name : clock(t, s);

  for (const [name, c] of Object.entries(columns)) {
    const bid = s.bids[name], winner = s.result === 'sold' && s.leader === name;
    const stuck = bid && bid.amount === undefined && (bid.refused || bid.forfeited);
    c.slot.className = ['slot', !bid && 'empty', bid?.amount !== undefined && 'opened', stuck && 'refused', winner && 'won',
      bid?.amount < BigInt(auction.reserve) && 'low', s.result === 'sold' && !winner && 'lost'].filter(Boolean).join(' ');
    if (bid?.amount !== undefined) {
      c.slot.style.setProperty('--h', at(bid.amount));
      c.slot.style.setProperty('--paid', winner ? `${Number(s.price) / Number(bid.amount) * 100}%` : '0%');
      c.value.replaceChildren(...(winner ? [el('small', { textContent: 'Pays' }), sol(s.price)] : [sol(bid.amount)]));
    }
    c.mark.replaceChildren(icon(stuck ? CROSS : LOCK));
    const [note, look] = !bid ? ['', ''] : bid.forfeited ? ['Bond lost', 'bad'] : bid.refused ? ['Copy refused', 'bad']
      : winner ? [`Bid ${sol(bid.amount)}`, 'good'] : bid.refunded ? ['Refunded', ''] : bid.amount === undefined ? ['Sealed', '']
      : bid.amount < BigInt(auction.reserve) ? ['Below reserve', ''] : s.leader === name ? ['Leads', 'good'] : ['Opened', ''];
    c.note.textContent = note;
    c.note.className = look;
  }
  price.classList.toggle('off', s.price === null);
  if (s.price !== null) { price.style.bottom = at(s.price); price.firstChild.textContent = sol(s.price); }
  reserve.classList.toggle('off', s.price === BigInt(auction.reserve));

  const bids = Object.values(s.bids), opened = bids.filter(b => b.amount !== undefined).length;
  const amount = value => value ? [sol(value), el('small', { textContent: ' SOL' })] : [el('span', { textContent: opened ? 'None' : 'Hidden' })];
  const kpi = (label, className, ...value) => el('div', { className }, el('dt', { textContent: label }), el('dd', {}, ...value));
  $('kpis').replaceChildren(
    kpi(s.result === 'sold' ? 'Price paid' : 'Clearing price', 'is-price', ...amount(s.price)),
    kpi('Highest bid', '', ...amount(s.highest)),
    kpi('Bids opened', '', `${opened} of ${bids.length}`),
    kpi(s.result && s.held === BigInt(auction.bond) ? 'Bond locked for good' : 'Deposits held', '', sol(s.held), el('small', { textContent: ' SOL' })));

  $('range').value = step;
  $('range').setAttribute('aria-valuetext', `${step + 1} of ${steps.length}: ${text}`);
  $('count').textContent = `${step + 1}/${steps.length}`;
  [...$('ticks').children].forEach((tick, i) => { tick.className = `${i <= step ? 'past' : ''} ${steps[i].result === 'rejected' ? 'no' : ''}`; });
  $('back').disabled = step === 0;
  $('forward').disabled = step === steps.length - 1;
  $('play').textContent = timer ? 'Pause' : step === steps.length - 1 ? 'Replay' : 'Play';
  renderFeed();
  whatIf();
}

function renderFeed() {
  const shown = lot.steps.slice(0, step + 1).map((t, i) => ({ t, i })).filter(({ t }) => !onlyRejected || t.result === 'rejected').reverse();
  $('feed').replaceChildren(...shown.map(({ t, i }) => {
    const bad = t.result === 'rejected', when = new Date(t.blockTime * 1000);
    const code = bad ? `${t.error.name}${t.error.code ? ` ${t.error.code}` : ''}` : 'Confirmed';
    return el('li', { className: `${bad ? 'no' : 'ok'}${i === step ? ' now' : ''}` }, link('tx', t.signature,
      el('b', { textContent: title(t.label) }), el('time', { dateTime: when.toISOString(), textContent: when.toISOString().slice(11, 19) }),
      el('code', { textContent: code }), el('code', { textContent: short(t.signature) })));
  }));
  if (!shown.length) $('feed').append(el('li', { className: 'none', textContent: 'No rejected transaction up to this point.' }));
}

// Pure arithmetic on the recorded bids. Shown only once the auction is over, so it spoils nothing.
function whatIf() {
  const { auction, steps } = lot, s = stateAt(lot, step), out = $('whatif');
  out.replaceChildren();
  let bid;
  try { bid = parseSol($('amount').value.trim()); } catch { return; }
  if ($('auction').value.trim() !== auction.address || bid > BigInt(auction.deposit)) return;
  if (bid < BigInt(auction.reserve)) return void out.append('Below the reserve, so it could never win.');
  if (!s.result) return void out.append('Play the auction to the end to see how this bid would have done.');
  const reserve = BigInt(auction.reserve), top = s.highest;
  if (bid > top) out.append('In this auction you would have ', el('strong', { textContent: `won and paid ${sol(top > reserve ? top : reserve)} SOL` }), '.');
  else out.append(`In this auction you would have lost to ${title(s.leader)}'s ${sol(top)} SOL${bid > s.second ? `, and raised the price to ${sol(bid)}` : ''}.`);
}

function stop() { clearTimeout(timer); timer = undefined; }
function go(to) { step = Math.max(0, Math.min(lot.steps.length - 1, to)); render(); }
function tickOn() {
  if (step >= lot.steps.length - 1) { stop(); return render(); }
  const next = lot.steps[step + 1];
  go(step + 1);
  timer = setTimeout(tickOn, next.event?.event === 'AuctionSettled' ? 2600 : next.result === 'rejected' ? 900 : 1500);
  $('play').textContent = 'Pause';
}
$('play').onclick = () => {
  if (timer) { stop(); return render(); }
  if (step === lot.steps.length - 1) step = lot.lastSeal;
  tickOn();
};
$('back').onclick = () => { stop(); go(step - 1); };
$('forward').onclick = () => { stop(); go(step + 1); };
$('range').oninput = e => { stop(); go(Number(e.target.value)); };
for (const [id, value] of [['f-all', false], ['f-bad', true]]) $(id).onclick = () => {
  onlyRejected = value;
  $('f-all').setAttribute('aria-pressed', String(!value));
  $('f-bad').setAttribute('aria-pressed', String(value));
  renderFeed();
};

function choose(key) {
  stop();
  lot = lots.find(l => l.key === key);
  for (const button of $('lots').children) button.setAttribute('aria-pressed', String(button.dataset.key === key));
  const { auction } = lot;
  $('auction').value = auction.address;
  $('cap').textContent = `Deposit ${sol(auction.deposit)} SOL`;
  $('min').onclick = () => { $('amount').value = sol(auction.reserve); whatIf(); };
  $('max').onclick = () => { $('amount').value = sol(auction.deposit); whatIf(); };
  const row = (label, kind, id) => el('div', {}, el('dt', { textContent: label }), el('dd', {}, link(kind, id, short(id))));
  $('info').replaceChildren(row('Program', 'address', data.programId), row('Auction', 'address', auction.address), row('Token vault', 'address', auction.vault),
    row('Token mint', 'address', data.mint), row('Seller', 'address', data.actors[auction.seller]), row('Deployment', 'tx', data.deploySignature));
  buildChart();
  step = lot.lastSeal;
  render();
}

function start() {
  lots = Object.keys(data.auctions).map(prepare);
  $('lots').replaceChildren(...lots.map(({ key, auction }) => {
    const button = el('button', { type: 'button', className: 'lot', onclick: () => choose(key) }, identicon(auction.address),
      el('span', {}, el('b', { textContent: `Auction ${auction.auctionId}` }), el('small', { textContent: `${Number(auction.item_amount).toLocaleString('en')} test tokens` })),
      el('span', { className: 'tag', textContent: `${auction.bids.length} bids, ended` }));
    button.dataset.key = key;
    return button;
  }));
  const sample = data.auctions.full, bid = sample.bids.find(b => b.bidder === sample.outcome.winner);
  const part = (label, value, className = '') => el('div', { className }, el('small', { textContent: label }), el('code', { textContent: value }));
  $('recipe').replaceChildren(part('Prefix', '"bid"'), part('Auction', short(sample.address)), part('Bidder', `${short(data.actors[bid.bidder])} (${title(bid.bidder)})`),
    part('Amount', `${bid.amount} lamports`), part('Salt, 32 random bytes', `${bid.salt.slice(0, 16)}…`), part('Commitment', bid.commitment, 'out'));
  $('app').hidden = false;
  choose(lots[0].key);
}

$('amount').oninput = $('auction').oninput = whatIf;
$('form').addEventListener('submit', async e => {
  e.preventDefault();
  $('error').textContent = $('saved').textContent = '';
  $('sealed').hidden = true;
  try {
    const { programId } = data;
    const [auction, bidder, amount] = ['auction', 'bidder', 'amount'].map(id => $(id).value.trim());
    if (!amount) throw new Error('Enter your bid');
    if (!bidder) throw new Error('Enter your wallet address');
    if (!auction) throw new Error('Enter the auction address');
    const lamports = parseSol(amount), salt = newSalt(), known = lots.find(l => l.auction.address === auction)?.auction;
    if (known && lamports > BigInt(known.deposit)) throw new Error(`A bid cannot be higher than the ${sol(known.deposit)} SOL deposit`);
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
  data = await response.json();
  start();
} catch (error) {
  console.error(error);
  $('intro').textContent = 'The recorded auctions could not be loaded. Reload the page, or serve the repository root over HTTP and open /web/.';
}
