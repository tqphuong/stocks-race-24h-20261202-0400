// Stocks race bot: thrust entry inside a day-trend, patient exits.
//
// Two facts drive the design. First, a round trip costs about 42 bps, so
// a trade must catch a real move: entries wait for the trailing hour's
// return to clear a per-symbol bar. Second, an hour's thrust alone is as
// often the end of a move as its start, so a thrust only counts inside a
// day-trend: the trailing four-hour return must clear its own bar too,
// with the fast EMA above the slow one. Both bars are raw returns, not
// volatility-normalised scores: a quiet tape inflates a z-score exactly
// when nothing is happening, and a real move deflates it.
// Exits are deliberately slower than entries — a wide trailing stop under
// the best close since entry (scaled to volatility, armed only once the
// position has had time to work), the close breaking under the slow EMA,
// a hard stop under the fill price, or a maximum hold — because in this
// tape the ordinary one-percent wiggle inside a trend is what bleeds a
// twitchy bot to death.
//
// Alongside the trend rides, a second sleeve rents the same trends more
// cheaply: when a symbol in a confirmed day-trend pulls back sharply over
// twenty minutes, buy the dip at a smaller size and sell the bounce at a
// fixed target — in this tape the twenty-minute wiggle inside a trend
// mean-reverts more often than it breaks. SPYX moves so little that
// neither sleeve can clear the cost of trading it, so it is not traded.
// Everything is a pure function of the bars seen so far: no clock, no
// randomness, no environment. Prices are floats of USDC for the signal
// maths only; order amounts are exact bigints from the shim's state.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const PRICE_SCALE = 1e7; // raw price units per USDC, from the pools file
const QUOTE_SCALE = 1e6; // raw quote units per USDC

// ---- tuning -------------------------------------------------------------
// momMin / trendMin: raw trailing returns (shares of price) over MOM_BARS
// and TREND_BARS that a symbol must show to open a trend trade. Raw, not
// volatility-normalised: a quiet tape inflates a z-score exactly when
// nothing is happening, and a real move deflates it.
// dipMin / dipTake: a dip trade opens when the trailing DIP_BARS return is
// at most -dipMin inside the same day-trend, and closes at +dipTake over
// its fill. trailK: trailing stop width in one-minute volatilities.
const APPETITE: Record<string, { momMin: number; trendMin: number; dipMin: number; dipTake: number; trailK: number; hardStop: number }> = {
  NVDAX: { momMin: 0.009, trendMin: 0.010, dipMin: 0.0045, dipTake: 0.009, trailK: 30, hardStop: 0.030 },
  TSLAX: { momMin: 0.0055, trendMin: 0.007, dipMin: 0.0030, dipTake: 0.0065, trailK: 30, hardStop: 0.026 },
  QQQX: { momMin: 0.0035, trendMin: 0.004, dipMin: 0.0016, dipTake: 0.0042, trailK: 30, hardStop: 0.016 },
  SPYX: { momMin: 0.99, trendMin: 0.99, dipMin: 0.99, dipTake: 0.99, trailK: 30, hardStop: 0.012 },
};

const FAST_SPAN = 15; // fast EMA, bars
const SLOW_SPAN = 75; // slow EMA, bars
const MOM_BARS = 60; // entry momentum lookback, bars
const TREND_BARS = 240; // day-trend lookback, bars
const DIP_BARS = 20; // dip lookback, bars
const VOL_BARS = 180; // volatility lookback, one-minute returns
const MAX_POSITIONS = 3; // held at once
const WEIGHT = 0.45; // share of equity aimed at a trend position
const DIP_WEIGHT = 0.30; // share of equity aimed at a dip position
const MAX_HOLD = 900; // bars after a trend entry before a time exit
const DIP_HOLD = 150; // bars after a dip entry before a time exit
const COOLDOWN = 180; // bars after an exit before the symbol may re-enter:
                       // a day has room for about one trend per symbol, and
                       // the re-entry after a quick reset is the blow-off top
const DIP_COOLDOWN = 15; // bars after a dip exit before the next dip entry
const TRAIL_FLOOR = 0.015; // narrowest trailing stop, share of price
const TRAIL_CAP = 0.030; // widest trailing stop, share of price
const TRAIL_ARM = 30; // bars a position must age before the trailing stop arms
const SLIP_BPS = 150; // max_slippage_bps sent with every order
// -------------------------------------------------------------------------

interface Track {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  entryUsd: number; // fill price of the open position, 0 when flat
  peakUsd: number; // best close since entry
  entrySeq: number; // batch seq of the fill that opened the position
  restUntil: number; // first seq at which a new entry is allowed
  pending: boolean; // a buy is decided but its fill has not been seen
  needsReset: boolean; // exited this trend episode: the four-hour return
  // must fall back under its entry bar before the symbol may re-enter
  kind: 'trend' | 'dip' | ''; // what opened the current position
  pendingKind: 'trend' | 'dip' | ''; // what the unfilled buy will open
}

const tracks = new Map<string, Track>();

function track(symbol: string): Track {
  let tr = tracks.get(symbol);
  if (tr === undefined) {
    tr = { closes: [], emaFast: 0, emaSlow: 0, entryUsd: 0, peakUsd: 0, entrySeq: -1, restUntil: -1, pending: false, needsReset: false, kind: '', pendingKind: '' };
    tracks.set(symbol, tr);
  }
  return tr;
}

/** Standard deviation of the last VOL_BARS one-minute returns of a close series. */
function volOf(closes: number[]): number {
  const n = Math.min(VOL_BARS, closes.length - 1);
  if (n < 30) return 0;
  let mean = 0;
  const rets: number[] = [];
  for (let i = 0; i < n; i++) {
    const r = closes[closes.length - 1 - i]! / closes[closes.length - 2 - i]! - 1;
    rets.push(r);
    mean += r;
  }
  mean /= n;
  let acc = 0;
  for (const r of rets) acc += (r - mean) * (r - mean);
  return Math.sqrt(acc / n);
}

/** Raw trailing return over `bars` closes; -1 while history is too short. */
function retOf(tr: Track, bars: number): number {
  if (tr.closes.length < bars + 30) return -1;
  const now = tr.closes[tr.closes.length - 1]!;
  const then = tr.closes[tr.closes.length - 1 - bars]!;
  return now / then - 1;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const seq = state.seq;

  // Fold fills in first: a filled buy opens the books for its symbol, a
  // filled sell closes them (the position map in state is the truth for
  // quantities; this only tracks entry price and peak for the exits).
  for (const f of batch.fills) {
    const tr = track(f.symbol);
    if (f.status !== 'filled') {
      // A refused buy must not wedge the symbol: clear its pending mark so
      // a later, better signal can try again.
      if (f.side === 'buy') {
        tr.pending = false;
        tr.pendingKind = '';
      }
      continue;
    }
    if (f.side === 'buy') {
      tr.entryUsd = Number(f.price) / PRICE_SCALE;
      tr.peakUsd = tr.entryUsd;
      tr.entrySeq = seq;
      tr.pending = false;
      tr.kind = tr.pendingKind === '' ? 'trend' : tr.pendingKind;
      tr.pendingKind = '';
    } else {
      tr.entryUsd = 0;
      tr.peakUsd = 0;
      tr.entrySeq = -1;
      tr.restUntil = seq + (tr.kind === 'dip' ? DIP_COOLDOWN : COOLDOWN);
      // Only a closed trend position ends the trend episode; a dip exit
      // is a pause inside it, not the end of it.
      if (tr.kind !== 'dip') tr.needsReset = true;
      tr.kind = '';
    }
  }

  // Fold the new bars into each symbol's series and EMAs.
  for (const b of batch.bars) {
    const tr = track(b.symbol);
    const close = Number(b.c) / PRICE_SCALE;
    tr.closes.push(close);
    if (tr.emaFast === 0) {
      tr.emaFast = close;
      tr.emaSlow = close;
    } else {
      tr.emaFast += (2 / (FAST_SPAN + 1)) * (close - tr.emaFast);
      tr.emaSlow += (2 / (SLOW_SPAN + 1)) * (close - tr.emaSlow);
    }
    if (tr.entryUsd > 0 && close > tr.peakUsd) tr.peakUsd = close;
  }

  const orders: OrderInput[] = [];
  const equityUsd = Number(state.equity) / QUOTE_SCALE;

  // Exits before entries: a sale decided now never funds a buy of this
  // same reply, and a symbol being exited is not re-entered at once.
  const exiting = new Set<string>();
  for (const [symbol, pos] of state.positions) {
    if (pos.qty <= 0n) continue;
    const tr = track(symbol);
    const close = state.close(symbol);
    if (close === null) continue;
    const closeUsd = Number(close) / PRICE_SCALE;
    if (tr.entryUsd === 0) {
      // A position with no fill on record (should not happen): adopt the
      // current close as its entry so the exits still guard it.
      tr.entryUsd = closeUsd;
      tr.peakUsd = closeUsd;
      tr.entrySeq = seq;
    }
    const appetite = APPETITE[symbol];
    if (appetite === undefined) continue;
    // The trend is gone only when the close itself breaks under the slow
    // EMA (with a buffer): a fast-EMA dip on a pause is not an exit.
    const trendGone = tr.closes.length >= SLOW_SPAN && closeUsd < tr.emaSlow * 0.996;
    let exit = false;
    if (tr.kind === 'dip') {
      // A dip trade is a rental, not a ride: out at its target, out when
      // the dip keeps dipping, out when its time is up, out with the trend.
      const tookProfit = closeUsd >= tr.entryUsd * (1 + appetite.dipTake);
      const dippedTooFar = closeUsd <= tr.entryUsd * (1 - 2.2 * appetite.dipMin);
      const timeUp = tr.entrySeq >= 0 && seq - tr.entrySeq >= DIP_HOLD;
      exit = tookProfit || dippedTooFar || timeUp || trendGone;
    } else {
      const vol = volOf(tr.closes);
      const trail = Math.min(TRAIL_CAP, Math.max(TRAIL_FLOOR, appetite.trailK * vol));
      const aged = tr.entrySeq >= 0 && seq - tr.entrySeq >= TRAIL_ARM;
      const stopTrail = aged && closeUsd <= tr.peakUsd * (1 - trail);
      const stopHard = closeUsd <= tr.entryUsd * (1 - appetite.hardStop);
      const tooLong = tr.entrySeq >= 0 && seq - tr.entrySeq >= MAX_HOLD;
      exit = stopTrail || stopHard || trendGone || tooLong;
    }
    if (exit) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIP_BPS });
      exiting.add(symbol);
    }
  }

  // Entries. Trend entries first: rank the symbols whose thrust clears
  // their bar inside a day-trend, strongest first. Dip entries then take
  // any slot still free: a sharp little pullback inside the same trend.
  const held = [...state.positions.values()].filter((p) => p.qty > 0n).length;
  let slots = Math.max(0, MAX_POSITIONS - held);
  let cashLeft = Number(state.cash);
  const entered = new Set<string>();
  const tryBuy = (symbol: string, weight: number, kind: 'trend' | 'dip'): boolean => {
    const room = state.weightRoom(symbol);
    const want = Math.floor(equityUsd * weight * QUOTE_SCALE);
    const notional = Math.min(want, Number(room), cashLeft);
    if (notional < 50 * QUOTE_SCALE) return false;
    orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(notional), max_slippage_bps: SLIP_BPS });
    const tr = track(symbol);
    tr.pending = true;
    tr.pendingKind = kind;
    cashLeft -= notional;
    entered.add(symbol);
    return true;
  };
  // A symbol is entry-ready when it is flat, rested and either inside a
  // live trend episode or fresh off a reset of the last one.
  const ready = (symbol: string, appetite: { trendMin: number }): Track | null => {
    if (state.positions.has(symbol) || exiting.has(symbol)) return null;
    const tr = track(symbol);
    if (seq < tr.restUntil || tr.pending) return null;
    // One bite per trend episode: after a trend exit, the four-hour
    // return must first fall back under its entry bar (the trend has
    // reset) before this symbol may be bought again.
    if (tr.needsReset) {
      if (retOf(tr, TREND_BARS) < appetite.trendMin) tr.needsReset = false;
      else return null;
    }
    return tr;
  };

  if (slots > 0) {
    const candidates: { symbol: string; z: number }[] = [];
    for (const symbol of state.symbols.keys()) {
      const appetite = APPETITE[symbol];
      if (appetite === undefined) continue;
      const tr = ready(symbol, appetite);
      if (tr === null) continue;
      const mom = retOf(tr, MOM_BARS);
      if (mom < appetite.momMin) continue;
      if (retOf(tr, TREND_BARS) < appetite.trendMin) continue;
      if (tr.emaFast > tr.emaSlow) candidates.push({ symbol, z: mom });
    }
    candidates.sort((a, b) => b.z - a.z);
    for (const c of candidates.slice(0, slots)) {
      if (tryBuy(c.symbol, WEIGHT, 'trend')) slots--;
    }
  }

  if (slots > 0) {
    const dips: { symbol: string; depth: number }[] = [];
    for (const symbol of state.symbols.keys()) {
      if (entered.has(symbol)) continue;
      const appetite = APPETITE[symbol];
      if (appetite === undefined) continue;
      const tr = ready(symbol, appetite);
      if (tr === null) continue;
      if (retOf(tr, TREND_BARS) < appetite.trendMin) continue;
      const closeUsd = tr.closes[tr.closes.length - 1];
      if (closeUsd === undefined || closeUsd <= tr.emaSlow) continue;
      const dip = retOf(tr, DIP_BARS);
      if (dip <= -appetite.dipMin) dips.push({ symbol, depth: -dip });
    }
    dips.sort((a, b) => b.depth - a.depth);
    for (const d of dips.slice(0, slots)) {
      if (tryBuy(d.symbol, DIP_WEIGHT, 'dip')) slots--;
    }
  }

  return orders;
}

await runBars({ onBatch });
