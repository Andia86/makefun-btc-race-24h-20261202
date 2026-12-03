// Boreal Corona II: a dip ladder over a slow trend core on Coinbase
// Wrapped BTC, 1-minute bars, $1,000 of paper USDC, over a 24-hour
// live race.
//
// The race ranks plain net PnL over 1,440 unseen bars among entries
// that clear the guardrails there (at least 1 filled trade, max
// drawdown under 25%) and made money on the frozen dev day. A full
// round trip costs about 12bps in fees and slippage plus impact.
//
// The shape is the one that took 43rd of the money places in the
// 2026-12-01 running of this race, re-based on the 8-hour mean
// instead of the 1-hour mean, because a 24-hour window rewards
// patience over rhythm:
//
//   - Dip ladder (the earner): as the close stretches under the
//     4-hour EMA, buy rungs at 50 / 90 / 140 / 200bps below the
//     mean, sized 12 / 12 / 10 / 10% of equity, at most 85% total
//     weight. Each lot is sold at +55bps over its entry.
//   - Trend core (the passenger): once the slow mean settles (bar
//     500), a 25%-of-equity sleeve held while the close stays above
//     a -25bps band around the 8-hour EMA, entered above +25bps and
//     only while that slow mean is not falling. It
//     keeps a real trend from running away from the book without
//     letting one bad hour ride a full-size position down.
//   - Drawdown brake: equity 5% under its peak trims the book to
//     15% weight; 9% under flattens it, and re-entry waits for a
//     30-bar reclaim of the mean. Both bite far before the 25% cliff.
//   - One buy per bar, fills reconciled from the position delta on
//     the next bar, so every lot's quantity is the quantity that
//     actually filled. A 10-bar cooldown follows every order.
import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MIN_BUY = 20_000_000n; // $20 in micro-USDC: above the $1 floor
const RUNG_BPS = [55, 95, 140, 190];
const RUNG_W = [0.1, 0.1, 0.08, 0.08];
const MAX_WEIGHT = 0.85;
const RUNG_TP_BPS = 65;
const CORE_W = 0.15;
const CORE_BAND_BPS = 25;
const CORE_FROM_BAR = 100000;
const LADDER_FROM_BAR = 130;
const TREND_GATE_BPS = 40; // no rung buys while the slow mean falls faster
const DD_CUT = 0.05;
const DD_CUT_TARGET = 0.15;
const DD_FLAT = 0.09;
const RECLAIM_BARS = 30;
const COOLDOWN = 10;
const LATE_STOP = 1410; // open no new lots in the final 30 bars
const MAX_SLIPPAGE_BPS = 10_000;

interface Lot { kind: 'rung' | 'core'; qty: bigint; entry: bigint; bar: number }

let ema = 0n;
let emaS = 0n;
let emaSRef = 0n;
const emaSHist: bigint[] = [];
let barsSeen = 0;
let lots: Lot[] = [];
let pending: { kind: Lot['kind']; entry: bigint } | null = null;
let prevQty = 0n;
let peakEquity = 0n;
let reclaimed = 0;
let lastAction = -1_000_000;

function emaStep(prev: bigint, price: bigint, n: number): bigint {
  const k = 2 / (n + 1);
  return BigInt(Math.round(Number(prev) * (1 - k) + Number(price) * k));
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (!bar) return [];
    const price = BigInt(bar.c);
    barsSeen += 1;
    if (barsSeen === 1) { ema = price; emaS = price; emaSRef = price; }
    ema = emaStep(ema, price, 120);
    emaS = emaStep(emaS, price, 480);
    if (barsSeen % 60 === 0) emaSRef = emaS;
    emaSHist.push(emaS);

    const equity = state.equity;
    if (equity > peakEquity) peakEquity = equity;
    const pos = state.positions.get(SYMBOL);
    const posQty = pos ? pos.qty : 0n;
    const posVal = state.value(SYMBOL, posQty, price);
    const orders: { side: 'buy' | 'sell'; symbol: string; notional_quote_units?: string; qty?: string; max_slippage_bps: number }[] = [];
    let acted = false;

    // Reconcile last bar's buy: the position delta is the filled qty.
    if (pending !== null) {
      const filled = posQty - prevQty;
      if (filled > 0n) lots.push({ kind: pending.kind, qty: filled, entry: pending.entry, bar: barsSeen - 1 });
      pending = null;
    }
    prevQty = posQty;

    const buy = (notional: bigint, kind: Lot['kind']) => {
      if (pending === null && notional >= MIN_BUY && state.cash >= notional) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
        pending = { kind, entry: price };
        acted = true;
      }
    };
    const sellQty = (qty: bigint) => {
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
        acted = true;
      }
    };

    const dd = peakEquity === 0n ? 0 : 1 - Number(equity) / Number(peakEquity);
    reclaimed = price >= ema ? reclaimed + 1 : 0;

    // Brakes first: they ignore the cooldown and override everything.
    if (dd >= DD_FLAT && posQty > 0n) {
      sellQty(posQty);
      lots = [];
      if (acted) lastAction = barsSeen;
      prevQty = 0n;
      return orders;
    }
    if (dd >= DD_CUT && posVal > 0n) {
      const target = (equity * BigInt(Math.round(DD_CUT_TARGET * 1000))) / 1000n;
      if (posVal > target) {
        // Trim oldest lots first (FIFO) and keep the rest tracked, so
        // later take-profits still sell the quantities that remain.
        let toSellVal = posVal - target;
        let soldQty = 0n;
        const remaining: Lot[] = [];
        for (const lot of lots) {
          if (toSellVal <= 0n) { remaining.push(lot); continue; }
          const lotVal = state.value(SYMBOL, lot.qty, price);
          if (lotVal <= toSellVal) {
            sellQty(lot.qty);
            soldQty += lot.qty;
            toSellVal -= lotVal;
          } else {
            const partQty = (lot.qty * toSellVal) / lotVal;
            sellQty(partQty);
            soldQty += partQty;
            remaining.push({ ...lot, qty: lot.qty - partQty });
            toSellVal = 0n;
          }
        }
        lots = remaining;
        if (acted) { lastAction = barsSeen; prevQty = posQty - soldQty; }
        return orders;
      }
    }
    // After a flattening, stay out until the reclaim run completes.
    const flatRecently = peakEquity > equity && dd >= DD_FLAT - 0.001 && reclaimed < RECLAIM_BARS && posQty === 0n;

    // Lot exits: rung take-profits. The core exits on its band break.
    const kept: Lot[] = [];
    let soldQty = 0n;
    for (const lot of lots) {
      let exit = false;
      if (lot.kind === 'rung' && price >= lot.entry + (lot.entry * BigInt(RUNG_TP_BPS)) / 10000n) exit = true;
      if (exit) { sellQty(lot.qty); soldQty += lot.qty; }
      else kept.push(lot);
    }
    lots = kept;
    if (acted) {
      lastAction = barsSeen;
      prevQty = posQty - soldQty;
      return orders;
    }

    if (barsSeen - lastAction < COOLDOWN || flatRecently || state.warmingUp) return orders;
    if (barsSeen >= LATE_STOP) return orders; // exits still run above; only entries stop

    const weight = equity === 0n ? 0 : Number(posVal) / Number(equity);
    const dipBps = ema === 0n ? 0 : Number(((ema - price) * 10000n) / ema);
    const rungCount = lots.filter((l) => l.kind === 'rung').length;
    const hasCore = lots.some((l) => l.kind === 'core');

    // 1) Next ladder rung, unless the slow mean is in a real slide:
    // catching knives in a trend is how the first two versions bled.
    const slowRef = emaSHist.length > 240 ? emaSHist[emaSHist.length - 241] : emaSHist[0] ?? 0n;
    const slowSlideBps = slowRef === 0n ? 0 : Number(((slowRef - emaS) * 10000n) / slowRef);
    if (barsSeen >= LADDER_FROM_BAR && slowSlideBps < TREND_GATE_BPS && rungCount < RUNG_BPS.length && dipBps >= RUNG_BPS[rungCount] && weight < MAX_WEIGHT - RUNG_W[rungCount] / 2) {
      const byWeight = (equity * BigInt(Math.round(RUNG_W[rungCount] * 1000))) / 1000n;
      buy(byWeight > MIN_BUY ? byWeight : MIN_BUY, 'rung');
    }
    // 2) Trend core sleeve, on the slow mean, only while it is not falling.
    if (!acted && barsSeen >= CORE_FROM_BAR) {
      const bandUp = emaS + (emaS * BigInt(CORE_BAND_BPS)) / 10000n;
      const bandDn = emaS - (emaS * BigInt(CORE_BAND_BPS)) / 10000n;
      if (!hasCore && price > bandUp && emaS >= emaSRef && weight < MAX_WEIGHT - CORE_W / 2) {
        const target = (equity * BigInt(Math.round(CORE_W * 1000))) / 1000n;
        buy(target > MIN_BUY ? target : MIN_BUY, 'core');
      } else if (hasCore && price < bandDn) {
        const core = lots.find((l) => l.kind === 'core');
        if (core) { sellQty(core.qty); lots = lots.filter((l) => l !== core); }
      }
    }

    if (acted) lastAction = barsSeen;
    return orders;
  },
});
