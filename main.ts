// Pump.fun paper sprint bot (sharpest 6h): sniper entry, disciplined exits.
// Paper money only; deterministic, no clock, no randomness.
//
// Entry: within one slot of creation, exactly one outside buyer beside the
// creator, creator bought modestly and has not sold, and real SOL already
// in the curve between 2.5 and 30. Exit: peel 70% at +14%, rest at +28%,
// cut at -8%, max hold 28 slots, bail if the creator sells while we hold.
import { BPS, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const STAKE = 75_000_000n;        // 0.075 SOL a coin
const MIN_BUY = 5_000_000n;
const MIN_REAL = 2_500_000_000n;  // 2.5 SOL already in the curve
const MAX_REAL = 30_000_000_000n;
const MAX_DEV_BUY = 2_500_000_000n;
const TP1 = 1400n, TP1_PART = 7000n, TP2 = 2800n, SL = 800n;
const MAX_HOLD = 28;
const SELL_FEE_BPS = 1250n;

interface Coin { dev: Pubkey; born: number; devBought: bigint; devSold: boolean; others: Set<Pubkey>; done: boolean }
interface OpenPos { opened: number; tookFirst: boolean }

const coins = new Map<Pubkey, Coin>();
const open = new Map<Pubkey, OpenPos>();

function sellProceeds(tokens: bigint, vq: bigint, vt: bigint, tx: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const net = (gross * (BPS - SELL_FEE_BPS)) / BPS - tx;
  return net > 0n ? net : 0n;
}

function track(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!coins.has(e.mint)) coins.set(e.mint, { dev: e.creator, born: e.slot, devBought: 0n, devSold: false, others: new Set(), done: false });
    } else if (e.event === 'TradeEvent') {
      const c = coins.get(e.mint);
      if (!c) continue;
      const amount = BigInt(e.quote_amount);
      if (e.user === c.dev) { if (e.is_buy) c.devBought += amount; else c.devSold = true; }
      else if (e.is_buy) c.others.add(e.user);
    }
  }
}

function exits(state: BotState, orders: OrderInput[]): void {
  const tx = state.txFeeLamports();
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    let pos = open.get(mint);
    if (!pos) { pos = { opened: state.slot, tookFirst: false }; open.set(mint, pos); }
    const value = sellProceeds(holding.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves, tx);
    const cost = holding.cost_lamports;
    const coin = coins.get(mint);
    const bail = (coin?.devSold ?? false) || state.slot - pos.opened >= MAX_HOLD
      || (cost > 0n && value * BPS <= cost * (BPS - SL))
      || (cost > 0n && value * BPS >= cost * (BPS + TP2));
    if (bail) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
      open.delete(mint);
      continue;
    }
    if (!pos.tookFirst && cost > 0n && value * BPS >= cost * (BPS + TP1)) {
      const part = (holding.token_amount * TP1_PART) / BPS;
      if (part > 0n) { orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 }); pos.tookFirst = true; }
    }
  }
  for (const mint of [...open.keys()]) if (!state.positions.has(mint)) open.delete(mint);
}

function entries(state: BotState, orders: OrderInput[]): void {
  const cap = state.hello.caps.max_open_positions;
  for (const [mint, c] of coins) {
    if (c.done) continue;
    if (state.slot - c.born > 1) { c.done = true; continue; }
    if (state.positions.has(mint)) { c.done = true; continue; }
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const tapeOk = c.others.size === 1 && !c.devSold && c.devBought > 0n && c.devBought <= MAX_DEV_BUY;
    const reserveOk = curve.real_quote_reserves >= MIN_REAL && curve.real_quote_reserves <= MAX_REAL;
    if (!tapeOk || !reserveOk) continue;
    if (state.committedPositionCount() + orders.length >= cap) return;
    let stake = STAKE;
    const maxBuy = state.maxBuyLamports(mint);
    if (stake > maxBuy) stake = maxBuy;
    const free = state.freeCashLamports();
    if (stake > free) stake = free;
    if (stake < MIN_BUY) continue;
    const vq = curve.virtual_quote_reserves, vt = curve.virtual_token_reserves;
    const tokens = vq > 0n ? (stake * vt) / (vq + stake) : 0n;
    const instant = sellProceeds(tokens, vq + stake, vt - tokens, state.txFeeLamports());
    if (instant * BPS < stake * 8000n) continue;  // too thin: fees eat it
    orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: 10_000 });
    c.done = true;
  }
}

await runBot({
  onBatch(state, batch) {
    track(batch);
    const orders: OrderInput[] = [];
    exits(state, orders);
    entries(state, orders);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
