// Curve-Fill Velocity Rotation — pump.fun paper bot for make.fun (pumpfun-replay/v2).
//
// Fresh strategy, deliberately different from VWAP-breakout, dip-buy, momentum-ladder,
// surge-pullback and fresh-launch scalp entries: it buys neither a dip nor a breakout level.
// It buys a bonding curve that is FILLING fast — real SOL reserves climbing while buys
// dominate the flow — and only while the price is in a healthy momentum band above its
// creation price, never parabolic. Capital then rotates: every exit (take-profit,
// stop-loss, trailing giveback, or max hold) frees a slot for the next filling curve, so
// the bot keeps turning over toward the 20-distinct-mints guardrail instead of holding
// stale coins.
//
// Entry (decided once per mint, age <= 1500 slots since its CreateEvent):
//   - at least 10 trades seen on the curve
//   - buy SOL volume >= 2x sell SOL volume since creation (flow is buy-dominated)
//   - real SOL reserves >= 0.10 SOL (the curve is actually filling, not just churning)
//   - current price between +6% and +45% over the creation price (momentum, not parabolic)
//   - stake 0.02 SOL, capped by the 1%-of-real-reserve size cap; max 5 open positions
//
// Exit (whole position, whichever comes first):
//   - take-profit at +20% over the entry fill price
//   - stop-loss at -8% under the entry fill price
//   - trailing exit: once the peak since entry reached +15%, sell on a 10% giveback
//   - max-hold exit 4000 slots after the entry fill
//
// Determinism: every decision is a pure function of replay state (slots, reserves, fills).
// No randomness, no clock, no network, no environment reads. All price comparisons are
// exact bigint cross-multiplications of virtual-reserve ratios — no floats anywhere.

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bot.ts';

const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 50n; // 0.02 SOL
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 200n; // 0.005 SOL
const MAX_SLIPPAGE_BPS = 500;
const MAX_AGE_SLOTS = 1500; // entry window after creation
const MIN_TRADES = 10;
const MIN_FILL_LAMPORTS = LAMPORTS_PER_SOL / 10n; // 0.10 SOL of real reserves
const MAX_HOLD_SLOTS = 4000;

interface Coin {
  createdSlot: number;
  price0Sol: bigint; // virtual SOL reserves at creation
  price0Tok: bigint; // virtual token reserves at creation
  buySol: bigint;
  sellSol: bigint;
  trades: number;
  lastTradeSlot: number; // the flow must still be live when we decide
  decided: boolean;
}

interface Held {
  entrySol: bigint; // SOL spent per token unit, as a ratio: entryNum / entryDen
  entryTok: bigint;
  peakSol: bigint;
  peakTok: bigint;
  entrySlot: number;
}

/** priceA >= priceB * pct / 100, with prices as (sol, tok) ratios. */
function priceAtLeast(aSol: bigint, aTok: bigint, bSol: bigint, bTok: bigint, pct: number): boolean {
  return aSol * bTok * 100n >= bSol * aTok * BigInt(pct);
}

/** priceA <= priceB * pct / 100, with prices as (sol, tok) ratios. */
function priceAtMost(aSol: bigint, aTok: bigint, bSol: bigint, bTok: bigint, pct: number): boolean {
  return aSol * bTok * 100n <= bSol * aTok * BigInt(pct);
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();

await runBot({
  onBatch(state, batch) {
    // Fold this batch's fills first: learn entry prices and drop closed positions.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        const q = BigInt(f.quote_lamports);
        const t = BigInt(f.token_amount);
        if (t > 0n) {
          held.set(f.mint, { entrySol: q, entryTok: t, peakSol: q, peakTok: t, entrySlot: f.slot });
        }
      } else if (f.side === 'sell' && f.status === 'filled') {
        held.delete(f.mint);
      }
    }

    // Fold this batch's events into per-coin flow stats.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            createdSlot: e.slot,
            price0Sol: BigInt(e.virtual_sol_reserves),
            price0Tok: BigInt(e.virtual_token_reserves),
            buySol: 0n,
            sellSol: 0n,
            trades: 0,
            lastTradeSlot: e.slot,
            decided: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.trades += 1;
          c.lastTradeSlot = e.slot;
          if (e.is_buy) c.buySol += BigInt(e.sol_amount);
          else c.sellSol += BigInt(e.sol_amount);
        }
      } else if (e.event === 'CompleteEvent') {
        coins.delete(e.mint);
        held.delete(e.mint);
      }
    }

    const orders: OrderInput[] = [];
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();

    // Exits first: free slots and cash before considering new entries.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const h = held.get(mint);
      if (h === undefined) continue; // entry fill not seen yet; wait a batch
      const vs = curve.virtual_quote_reserves;
      const vt = curve.virtual_token_reserves;
      if (vs <= 0n || vt <= 0n) continue;
      // Track the peak price since entry.
      if (vs * h.peakTok > h.peakSol * vt) {
        h.peakSol = vs;
        h.peakTok = vt;
      }
      let exit = false;
      if (priceAtLeast(vs, vt, h.entrySol, h.entryTok, 120)) exit = true; // take-profit +20%
      else if (priceAtMost(vs, vt, h.entrySol, h.entryTok, 92)) exit = true; // stop-loss -8%
      else if (
        priceAtLeast(h.peakSol, h.peakTok, h.entrySol, h.entryTok, 115) &&
        priceAtMost(vs, vt, h.peakSol, h.peakTok, 90)
      ) {
        exit = true; // trailing: 10% giveback after a +15% peak
      } else if (batch.slot - h.entrySlot >= MAX_HOLD_SLOTS) {
        exit = true; // max hold: rotate capital
      }
      if (exit) {
        const sell: SellInput = {
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        };
        orders.push(sell);
        held.delete(mint);
      }
    }

    // Entries: coins whose curve is filling fast with buy-dominated flow.
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
      const c = coins.get(e.mint);
      if (c === undefined || c.decided) continue;
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) {
        c.decided = true;
        continue;
      }
      const age = batch.slot - c.createdSlot;
      if (age > MAX_AGE_SLOTS) {
        c.decided = true;
        continue;
      }
      if (c.trades < MIN_TRADES) continue;
      if (batch.slot - c.lastTradeSlot > 300) continue; // flow went stale; do not chase it
      if (c.buySol < 2n * c.sellSol) continue;
      if (curve.real_quote_reserves < MIN_FILL_LAMPORTS) continue;
      const vs = curve.virtual_quote_reserves;
      const vt = curve.virtual_token_reserves;
      if (vs <= 0n || vt <= 0n || c.price0Sol <= 0n || c.price0Tok <= 0n) continue;
      if (!priceAtLeast(vs, vt, c.price0Sol, c.price0Tok, 106)) continue; // momentum +6%
      if (!priceAtMost(vs, vt, c.price0Sol, c.price0Tok, 145)) continue; // not parabolic +45%
      const cap = state.maxBuyLamports(e.mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      c.decided = true;
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (free < amount + tx) continue;
      const buy: BuyInput = {
        side: 'buy',
        mint: e.mint,
        quote_lamports: amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      };
      orders.push(buy);
      free -= amount + tx;
      slots -= 1;
    }

    return orders;
  },
});
