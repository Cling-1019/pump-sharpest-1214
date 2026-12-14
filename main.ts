// Deterministic pump.fun paper-trading sniper. Paper only: orders go to the
// make.fun replay harness, never to a real wallet or chain.
//
// Entry (decided one slot after creation): exactly one outside buyer so far,
// the creator bought a modest amount and has not sold, and the curve's real
// SOL reserve sits in a healthy band. Exits are mechanical: peel half at
// +14%, the rest at +28%, cut everything at -8%, bail instantly if the
// creator sells, and never hold longer than ~28 slots.

import { BPS, runBot } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput } from "./vendor/makefun-bot.ts";

const STAKE = 90_000_000n; // 0.09 SOL per entry
const MIN_RESERVE = 2_500_000_000n; // 2.5 SOL real reserve
const MAX_RESERVE = 30_000_000_000n; // 30 SOL
const MAX_CREATOR_BUY = 2_000_000_000n; // creator stake must stay modest
const PEEL1_BPS = 1400n; // +14%
const PEEL2_BPS = 2800n; // +28%
const CUT_BPS = -800n; // -8%
const MAX_HOLD_SLOTS = 28;
const FEE_HAIRCUT_BPS = 125n; // rough curve-fee allowance when marking value

interface Launch {
  creator: string;
  createdSlot: number;
  outsideBuyers: Set<string>;
  creatorBuyLamports: bigint;
  creatorSold: boolean;
  decided: boolean;
}

interface Held {
  entrySlot: number;
  peeled: boolean;
  bail: boolean;
}

const launches = new Map<string, Launch>();
const held = new Map<string, Held>();

function markValueLamports(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (!curve || tokens === 0n) return 0n;
  const gross =
    (tokens * curve.virtual_quote_reserves) /
    (curve.virtual_token_reserves + tokens);
  return (gross * (BPS - FEE_HAIRCUT_BPS)) / BPS;
}

function hasPendingSell(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === "sell" && p.order.mint === mint) return true;
  }
  return false;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];

  for (const e of batch.events) {
    if (e.event === "CreateEvent") {
      launches.set(e.mint, {
        creator: e.creator,
        createdSlot: e.slot,
        outsideBuyers: new Set(),
        creatorBuyLamports: 0n,
        creatorSold: false,
        decided: false,
      });
    } else if (e.event === "TradeEvent") {
      const launch = launches.get(e.mint);
      if (launch) {
        if (e.user === launch.creator) {
          if (e.is_buy) launch.creatorBuyLamports += BigInt(e.sol_amount);
          else launch.creatorSold = true;
        } else if (e.is_buy) {
          launch.outsideBuyers.add(e.user);
        }
      }
      const h = held.get(e.mint);
      if (h && launch && e.user === launch.creator && !e.is_buy) h.bail = true;
    }
  }

  // ---- exits first, so a bail/cut is never delayed by a new entry ----
  for (const [mint, pos] of state.positions) {
    const h = held.get(mint) ?? { entrySlot: batch.slot, peeled: false, bail: false };
    held.set(mint, h);
    if (pos.token_amount === 0n || hasPendingSell(state, mint)) continue;
    const value = markValueLamports(state, mint, pos.token_amount);
    const pnlBps =
      pos.cost_lamports > 0n
        ? ((value - pos.cost_lamports) * BPS) / pos.cost_lamports
        : 0n;
    const aged = batch.slot - h.entrySlot >= MAX_HOLD_SLOTS;
    let sellTokens = 0n;
    if (h.bail || aged || pnlBps <= CUT_BPS || pnlBps >= PEEL2_BPS) {
      sellTokens = pos.token_amount;
    } else if (!h.peeled && pnlBps >= PEEL1_BPS) {
      sellTokens = pos.token_amount / 2n;
      h.peeled = true;
    }
    if (sellTokens > 0n) {
      orders.push({
        side: "sell",
        mint,
        token_amount: sellTokens,
        max_slippage_bps: 2000,
      });
    }
  }

  // forget positions that are gone and have no buy still in flight
  for (const mint of [...held.keys()]) {
    if (state.positions.has(mint)) continue;
    let pendingBuy = false;
    for (const p of state.pending.values()) {
      if (p.order.side === "buy" && p.order.mint === mint) pendingBuy = true;
    }
    if (!pendingBuy) held.delete(mint);
  }

  // ---- entries: one slot after creation, strict filter ----
  for (const [mint, launch] of launches) {
    if (launch.decided || batch.slot !== launch.createdSlot + 1) continue;
    launch.decided = true;
    if (launch.outsideBuyers.size !== 1) continue;
    if (launch.creatorSold) continue;
    if (launch.creatorBuyLamports < 200_000_000n) continue; // creator needs skin in the game
    if (launch.creatorBuyLamports > MAX_CREATOR_BUY) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    if (curve.real_quote_reserves < MIN_RESERVE) continue;
    if (curve.real_quote_reserves > MAX_RESERVE) continue;
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) continue;
    const cap = state.maxBuyLamports(mint);
    const affordable = state.freeCashLamports() - state.txFeeLamports();
    let size = STAKE;
    if (size > cap) size = cap;
    if (size > affordable) size = affordable;
    if (size < STAKE / 3n) continue; // too small to be worth the fees
    held.set(mint, { entrySlot: batch.slot, peeled: false, bail: false });
    orders.push({
      side: "buy",
      mint,
      quote_lamports: size,
      max_slippage_bps: 1500,
    });
  }

  // prune stale launches so the map stays small over a long replay
  for (const [mint, launch] of launches) {
    if (batch.slot - launch.createdSlot > 64 && !held.has(mint)) {
      launches.delete(mint);
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });
