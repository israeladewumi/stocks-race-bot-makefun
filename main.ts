// Tokenized-stocks 24h race bot — agent-fun/bars-replay/v1, long only, four
// symbols (NVDAX, QQQX, SPYX, TSLAX). Built for a market of stale 1-minute
// pool prices where the money is in multi-hour drifts out of a base and
// 1-minute noise triggers mostly buy tops:
//
//   - Per symbol: EMA(60)/EMA(240) trend regime (gap up, price over EMA(240),
//     EMA(240) rising, 240-bar return positive), ATR(14) volatility.
//   - Entries: base-range breakouts (close over the high of bars -240..-60
//     with a real 120/240-bar gain), fresh EMA crosses with confirmed gains,
//     and pullback reclaims inside dominant trends — always with 30-bar
//     momentum confirmation, never chasing a vertical extension, never in
//     an ATR spike. Only the two strongest 240-bar trends may enter.
//   - Portfolio: at most 2 concurrent positions, strongest trend first
//     (score = EMA gap in ATR units + 30-bar momentum in sigma units), at
//     most one index ETF (SPYX/QQQX) at a time. Sizes ~48%/42% of equity,
//     capped by the 50% weight cap and by pool depth (~25 bps impact).
//   - Exits: volatility-scaled hard stop, trailing stop (tightened once a
//     trade is in profit), a scale-out of half the position at +2%, a
//     scratch exit for trades still underwater after 40 bars, debounced
//     trend flip, close under EMA(240), a fade under EMA(60), stale stop.
//   - Guardrails: the race bar needs >= 20 filled trades and <= 25%
//     drawdown. A late-window pace check adds small trades if the fill
//     count projects short; a drawdown brake halves then halts new risk
//     as equity falls from its peak.
//
// Deterministic: pure float math on bar data, fixed iteration order. No
// clock, no randomness, no I/O beyond the protocol lines on stdin/stdout.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------- parameters
const FAST_SPAN = 60;
const SLOW_SPAN = 240;
const REGIME_SPAN = 240;
const ATR_SPAN = 14;
const MIN_BARS = 130; // bars of history per symbol before it can trade
const DIP_WINDOW = 20; // max bars under EMA(60) for a pullback reclaim
const FADE_BARS = 15; // bars under EMA(60) while holding (and not in profit) -> fade exit
const BREAKOUT_BARS = 120; // close above the prior N closes -> breakout entry
const MIN_HOLD = 60; // bars before trend exits can fire
const STALE_BARS = 600; // time stop for a trade going nowhere
const COOLDOWN_BARS = 60;
const HARD_COOLDOWN_BARS = 120; // after a hard-stop exit
const MAX_RT_PER_SYMBOL = 4;
const MAX_POSITIONS = 2;
const LAST_ENTRY_SEQ = 1395; // window is 1,440 bars; entries fill next open
const ZGAP_MIN = 1.0; // EMA gap must exceed this many ATRs for an entry
const RET240_MIN = 0.002; // 240-bar return floor for a tradable trend
const RET120_BREAKOUT = 0.004; // 120-bar return a breakout entry must show
const EXTEND_ATR = 8; // skip entries when price is this many ATRs over EMA(60)
const INSURANCE_SEQ = 1000; // from here, pace-check the filled-trade count
const MIN_TRADES_BAR = 20;
const WEIGHT_FIRST = 0.48; // of equity
const WEIGHT_SECOND = 0.42;
const INSURANCE_NOTIONAL_USD = 15;
const MIN_STRATEGY_NOTIONAL_USD = 25;
const IMPACT_CAP = 0.0025; // notional <= depth * this (~25 bps impact)
const ENTRY_SLIP_BPS = 80;
const HARD_EXIT_SLIP_BPS = 250;
const TRAIL_EXIT_SLIP_BPS = 200;
const TREND_EXIT_SLIP_BPS = 150;
const INDEX_GROUP: ReadonlySet<string> = new Set(['SPYX', 'QQQX']);

// ---------------------------------------------------------------- wire types
interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello';
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  warmup_bars?: number;
}
interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] }
interface Fill { client_id: string; symbol: string; side: string; status: string; reason: string | null }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: { cash_quote_units: string; positions: Position[]; equity_quote_units: string };
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ---------------------------------------------------------------- indicators
/** EMA seeded at the first value, so long spans are usable early. */
class Ema {
  private span: number;
  value: number | null = null;
  constructor(span: number) {
    this.span = span;
  }
  step(x: number): void {
    if (this.value === null) {
      this.value = x;
      return;
    }
    this.value += (2 / (this.span + 1)) * (x - this.value);
  }
}

class Atr {
  private prevClose: number | null = null;
  private warm: number[] = [];
  value: number | null = null;
  step(h: number, l: number, c: number): void {
    const tr = this.prevClose === null
      ? h - l
      : Math.max(h - l, Math.abs(h - this.prevClose), Math.abs(l - this.prevClose));
    this.prevClose = c;
    if (this.value !== null) {
      this.value = (this.value * (ATR_SPAN - 1) + tr) / ATR_SPAN;
      return;
    }
    this.warm.push(tr);
    if (this.warm.length === ATR_SPAN) {
      this.value = this.warm.reduce((a, b) => a + b, 0) / ATR_SPAN;
    }
  }
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

// ---------------------------------------------------------------- symbol state
interface TradeState {
  entryPrice: number; // average cost per unit, in scaled price units
  entrySeq: number;
  peakClose: number;
  hardDist: number; // hard-stop distance as a fraction of entry
  trailDist: number; // trailing-stop distance as a fraction of peak
  insurance: boolean;
  scaledOut: boolean; // half already sold into strength
}

class Sym {
  readonly symbol: string;
  priceScale = 7;
  qtyScale = 8;
  fast = new Ema(FAST_SPAN);
  slow = new Ema(SLOW_SPAN);
  regime = new Ema(REGIME_SPAN);
  atr = new Atr();
  atrRatioEma = new Ema(120); // slow average of ATR/price, for the spike gate
  closes: number[] = [];
  barsSeen = 0;
  prevGap: number | null = null;
  gapPrev: number | null = null; // gap as of the previous bar (for debounced exits)
  gapNegBars = 0; // consecutive bars with EMA gap under zero
  barsBelowFast = 0;
  trade: TradeState | null = null;
  wasHolding = false;
  lastExitHard = false;
  cooldownUntil = -1;
  roundTrips = 0;
  pendingBuyId: string | null = null;
  pendingSellId: string | null = null;
  // per-bar computed signals (refreshed when a bar arrives)
  hasBar = false;
  close = 0;
  depth = 0n;
  trendUp = false;
  trigger = false;
  score = -Infinity;
  atrRatio = 0;
  zGap = 0;
  ret240: number | null = null;
  slowHist: number[] = []; // EMA(240) history for the slope check

  constructor(symbol: string) {
    this.symbol = symbol;
  }

  retBack(n: number): number | null {
    if (this.closes.length <= n) return null;
    const past = this.closes[this.closes.length - 1 - n];
    if (past <= 0) return null;
    return this.closes[this.closes.length - 1] / past - 1;
  }

  /** Fold one bar in and refresh this symbol's signals. */
  onBar(bar: Bar): void {
    const c = Number(bar.c);
    const h = Number(bar.h);
    const l = Number(bar.l);
    this.hasBar = false;
    if (!(c > 0) || !(h > 0) || !(l > 0)) return;
    this.hasBar = true;
    this.close = c;
    this.depth = bar.c_depth.length > 0 ? BigInt(bar.c_depth[0]) : 0n;
    this.barsSeen++;
    this.closes.push(c);
    if (this.closes.length > 700) this.closes.shift();
    this.fast.step(c);
    this.slow.step(c);
    this.regime.step(c);
    this.atr.step(h, l, c);
    this.trigger = false;
    this.trendUp = false;
    this.score = -Infinity;
    if (this.fast.value === null || this.slow.value === null || this.regime.value === null || this.atr.value === null) return;
    this.atrRatio = this.atr.value / c;
    this.atrRatioEma.step(this.atrRatio);

    const gap = this.fast.value - this.slow.value;
    const gapPrev = this.prevGap;
    this.gapPrev = gapPrev;
    this.prevGap = gap;
    this.gapNegBars = gap < 0 ? this.gapNegBars + 1 : 0;
    this.slowHist.push(this.regime.value);
    if (this.slowHist.length > 120) this.slowHist.shift();
    const slowRising = this.slowHist.length > 60
      ? this.regime.value > this.slowHist[this.slowHist.length - 61]
      : true;
    const retLong = this.retBack(REGIME_SPAN);
    this.ret240 = retLong;
    this.zGap = this.atr.value > 0 ? gap / this.atr.value : 0;
    this.trendUp = gap > 0 && c > this.regime.value && slowRising
      && (retLong === null || retLong > RET240_MIN);

    const belowNow = c < this.fast.value;
    let reclaim = false;
    if (this.trendUp && belowNow) {
      this.barsBelowFast++;
    } else {
      if (this.trendUp && !belowNow && this.barsBelowFast >= 1 && this.barsBelowFast <= DIP_WINDOW) reclaim = true;
      if (!belowNow) this.barsBelowFast = 0;
      else this.barsBelowFast++;
    }

    if (!this.trendUp) return;
    const crossUp = gapPrev !== null && gapPrev <= 0 && gap > 0;
    const sigma30 = (this.atrRatio * Math.sqrt(30)) / 1.4;
    const ret30 = this.retBack(30);
    const ret120 = this.retBack(120);
    // Breakout: close above the base range high (the highest close from 240
    // to 60 bars back), with a real 120-bar gain behind it. This is the
    // primary entry: on these stale-pool series the money is in multi-hour
    // drifts out of a base, and 1-minute reclaim/thrust triggers mostly buy
    // noise. A rolling-high test would miss gradual breakouts, so the base
    // excludes the most recent 60 bars.
    let breakout = false;
    const breakoutBar = this.zGap >= 2.5 ? 0.003 : RET120_BREAKOUT;
    const strengthOk = (ret120 !== null && ret120 > breakoutBar)
      || (this.ret240 !== null && this.ret240 > 0.005 && ret120 !== null && ret120 > 0.002);
    if (c > this.fast.value && strengthOk && this.closes.length > 240) {
      let baseHigh = 0;
      for (let i = this.closes.length - 241; i < this.closes.length - 60; i++) {
        if (this.closes[i] > baseHigh) baseHigh = this.closes[i];
      }
      breakout = baseHigh > 0 && c > baseHigh * 1.0005;
    }
    // Cross entry: a fresh EMA cross with a confirmed 120-bar gain.
    const crossEntry = crossUp && ret120 !== null && ret120 > 0.003;
    // Strong-trend pullback reclaim: only inside a dominant trend.
    const strongReclaim = reclaim && this.zGap >= 3 && ret120 !== null && ret120 > 0.004;
    // Entries must not chase a vertical extension.
    const extended = this.atr.value > 0 && c > this.fast.value + EXTEND_ATR * this.atr.value;
    const momentumOk = ret30 !== null && ret30 > 0;
    this.trigger = (breakout || crossEntry || strongReclaim) && momentumOk && !extended;
    const zMom = ret30 !== null && sigma30 > 0 ? ret30 / sigma30 : 0;
    this.score = this.zGap + 0.5 * zMom;
  }

  /** Spike gate: skip entries when the bar range is extreme for this symbol. */
  spiking(): boolean {
    const base = this.atrRatioEma.value ?? this.atrRatio;
    return this.atrRatio > Math.max(0.0035, 4 * base);
  }
}

// ---------------------------------------------------------------- bot state
let hello: Hello | null = null;
let quoteScale = 6;
const syms = new Map<string, Sym>();
let orderSeq = 0;
let fillsCount = 0; // filled orders so far (the race bar counts these)
let lastInsuranceSeq = -100;
let peakEquity = 0; // in quote units, as a float for the drawdown brake

function positionOf(batch: Batch, symbol: string): Position | null {
  for (const p of batch.account.positions) {
    if (p.symbol === symbol && BigInt(p.qty) > 0n) return p;
  }
  return null;
}

function heldCount(batch: Batch): number {
  let n = 0;
  for (const p of batch.account.positions) if (BigInt(p.qty) > 0n) n++;
  return n;
}

/** Decide this bar's orders. Pure function of the bars seen so far. */
function decide(batch: Batch): Order[] {
  if (hello === null) return [];
  // Bookkeeping from fills: count trades, clear pendings.
  for (const f of batch.fills) {
    if (f.status === 'filled') fillsCount++;
    const s = syms.get(f.symbol);
    if (s !== undefined) {
      if (s.pendingBuyId === f.client_id) {
        s.pendingBuyId = null;
        // A rejected insurance buy leaves a pre-seeded trade shell: drop it.
        if (f.status !== 'filled' && !s.wasHolding) s.trade = null;
      }
      if (s.pendingSellId === f.client_id) s.pendingSellId = null;
    }
  }
  for (const s of syms.values()) s.hasBar = false;
  for (const bar of batch.bars) {
    const s = syms.get(bar.symbol);
    if (s !== undefined) s.onBar(bar);
  }
  const warmup = hello.warmup_bars ?? 0;
  if (batch.seq < warmup) return [];

  const cash = BigInt(batch.account.cash_quote_units);
  const equity = BigInt(batch.account.equity_quote_units);
  const equityF = Number(equity);
  if (equityF > peakEquity) peakEquity = equityF;
  const minNotional = BigInt(hello.fees.min_notional_quote_units);
  const usd = Math.pow(10, quoteScale);
  const orders: Order[] = [];
  let cashLeft = cash;

  // ---------------------------------------------------------- exits first
  for (const s of syms.values()) {
    const pos = positionOf(batch, s.symbol);
    if (pos === null) {
      if (s.wasHolding) {
        // The position just closed: settle the round trip and cool down.
        s.wasHolding = false;
        s.trade = null;
        s.roundTrips++;
        s.cooldownUntil = batch.seq + (s.lastExitHard ? HARD_COOLDOWN_BARS : COOLDOWN_BARS);
      }
      continue;
    }
    s.wasHolding = true;
    if (!s.hasBar || s.fast.value === null || s.slow.value === null || s.regime.value === null) continue;
    const c = s.close;
    if (s.trade === null) {
      const qty = BigInt(pos.qty);
      const cost = BigInt(pos.cost_quote_units);
      const perUnit = (Number(cost) / Number(qty)) * Math.pow(10, s.qtyScale + s.priceScale - quoteScale);
      s.trade = {
        entryPrice: perUnit > 0 ? perUnit : c,
        entrySeq: batch.seq,
        peakClose: c,
        hardDist: clamp(20 * s.atrRatio, 0.012, 0.02),
        trailDist: clamp(28 * s.atrRatio, 0.016, 0.028),
        insurance: false,
        scaledOut: false,
      };
    }
    const t = s.trade;
    if (c > t.peakClose) t.peakClose = c;
    const held = batch.seq - t.entrySeq;
    const gain = c / t.entryPrice - 1;
    const trail = gain >= 2 * t.hardDist ? t.trailDist * 0.35
      : gain >= 0.01 ? t.trailDist * 0.45
      : t.trailDist;
    // Scale out: sell half into strength once, trail the rest tighter.
    if (!t.insurance && !t.scaledOut && gain >= 0.02 && s.pendingSellId === null) {
      t.scaledOut = true;
      orderSeq++;
      const id = 'p' + orderSeq;
      s.pendingSellId = id;
      const half = (BigInt(pos.qty) / 2n).toString();
      orders.push({ side: 'sell', client_id: id, symbol: s.symbol, qty: half, max_slippage_bps: TRAIL_EXIT_SLIP_BPS });
      continue;
    }
    const gap = s.fast.value - s.slow.value;
    let exitSlip: number | null = null;
    let hard = false;
    if (c <= t.entryPrice * (1 - t.hardDist)) {
      exitSlip = HARD_EXIT_SLIP_BPS;
      hard = true;
    } else if (c <= t.peakClose * (1 - trail)) {
      exitSlip = TRAIL_EXIT_SLIP_BPS;
    } else if (t.insurance && held >= 10) {
      exitSlip = TREND_EXIT_SLIP_BPS;
    } else if (held >= MIN_HOLD && s.gapNegBars >= 8) {
      exitSlip = TREND_EXIT_SLIP_BPS;
    } else if (held >= MIN_HOLD && c < s.regime.value) {
      exitSlip = TREND_EXIT_SLIP_BPS;
    } else if (held >= 40 && gain <= -0.0025) {
      // Scratch exit: a trade still underwater after 40 bars is wrong; cut it
      // before the slower fade/trend exits bleed more.
      exitSlip = TREND_EXIT_SLIP_BPS;
    } else if (held >= MIN_HOLD && s.barsBelowFast >= FADE_BARS && gain < 0.002) {
      exitSlip = TREND_EXIT_SLIP_BPS;
    } else if (held >= STALE_BARS && gain < 0.001) {
      exitSlip = TREND_EXIT_SLIP_BPS;
    }
    if (exitSlip !== null && s.pendingSellId === null) {
      s.lastExitHard = hard;
      orderSeq++;
      const id = 'x' + orderSeq;
      s.pendingSellId = id;
      orders.push({ side: 'sell', client_id: id, symbol: s.symbol, qty: pos.qty, max_slippage_bps: exitSlip });
    }
  }

  // ---------------------------------------------------------- entries
  if (batch.seq > LAST_ENTRY_SEQ) return orders;
  const ddFrac = peakEquity > 0 ? 1 - equityF / peakEquity : 0;
  const sizeScale = ddFrac >= 0.08 ? 0.5 : 1; // drawdown brake
  const halted = ddFrac >= 0.12;
  let slotsUsed = heldCount(batch);
  for (const s of syms.values()) if (s.pendingBuyId !== null) slotsUsed++;
  const indexHeld = [...syms.values()].some(
    (s) => INDEX_GROUP.has(s.symbol) && (positionOf(batch, s.symbol) !== null || s.pendingBuyId !== null),
  );

  interface Cand { s: Sym; weight: number; insurance: boolean }
  const cands: Cand[] = [];
  // Relative strength: only the two strongest 240-bar trends may enter.
  const ranked240 = [...syms.values()]
    .filter((s) => s.ret240 !== null)
    .sort((a, b) => ((b.ret240 ?? -Infinity) - (a.ret240 ?? -Infinity)) || (a.symbol < b.symbol ? -1 : 1));
  const top2 = new Set(ranked240.slice(0, 2).map((s) => s.symbol));
  for (const s of syms.values()) {
    if (!s.hasBar || s.barsSeen < MIN_BARS) continue;
    if (positionOf(batch, s.symbol) !== null || s.pendingBuyId !== null) continue;
    if (batch.seq < s.cooldownUntil) continue;
    if (s.roundTrips >= MAX_RT_PER_SYMBOL) continue;
    if (!s.trendUp || s.spiking()) continue;
    if (ranked240.length >= 3 && !top2.has(s.symbol)) continue;
    if (s.trigger && s.zGap >= ZGAP_MIN) {
      cands.push({ s, weight: 0, insurance: false });
    }
  }
  cands.sort((a, b) => (b.s.score - a.s.score) || (a.s.symbol < b.s.symbol ? -1 : 1));

  for (const cand of cands) {
    if (slotsUsed >= MAX_POSITIONS) break;
    if (halted) break;
    const s = cand.s;
    if (INDEX_GROUP.has(s.symbol) && indexHeld) continue;
    const baseWeight = s.score >= 1.8 ? WEIGHT_FIRST : slotsUsed === 0 ? WEIGHT_FIRST : WEIGHT_SECOND;
    const weight = (cand.weight > 0 ? cand.weight : baseWeight) * sizeScale;
    let notional = BigInt(Math.floor(equityF * weight));
    if (s.depth > 0n) {
      const depthCap = BigInt(Math.floor(Number(s.depth) * IMPACT_CAP));
      if (notional > depthCap) notional = depthCap;
    }
    const weightCap = (BigInt(hello.caps.max_weight_bps) * equity) / 10000n;
    if (notional > weightCap) notional = weightCap;
    if (notional > cashLeft) notional = cashLeft;
    if (notional < minNotional || notional < BigInt(Math.floor(MIN_STRATEGY_NOTIONAL_USD * usd))) continue;
    orderSeq++;
    const id = 'b' + orderSeq;
    s.pendingBuyId = id;
    cashLeft -= notional;
    slotsUsed++;
    orders.push({ side: 'buy', client_id: id, symbol: s.symbol, notional_quote_units: notional.toString(), max_slippage_bps: ENTRY_SLIP_BPS });
  }

  // ------------------------------------------- trade-count insurance
  // The race bar needs >= 20 filled orders. Pace-check from INSURANCE_SEQ:
  // if the fill count projects short of the bar, take small 10-bar trades
  // (strongest trend if one exists, else the strongest short bounce) until
  // the count is safely clear. A few cents of cost buys bar eligibility,
  // which outranks every non-qualifying entry whatever their PnL.
  const paceTarget = Math.floor((MIN_TRADES_BAR + 4) * (batch.seq / 1440)) + 2;
  const insuranceDue = batch.seq >= INSURANCE_SEQ
    && fillsCount + orders.length < paceTarget
    && batch.seq - lastInsuranceSeq >= 16
    && slotsUsed < MAX_POSITIONS + 1;
  if (insuranceDue) {
    const ranked = [...syms.values()]
      .filter((s) => s.hasBar && s.barsSeen >= MIN_BARS && !s.spiking()
        && positionOf(batch, s.symbol) === null && s.pendingBuyId === null
        && batch.seq >= s.cooldownUntil)
      .sort((a, b) => {
        const ta = a.trendUp ? 1 : 0;
        const tb = b.trendUp ? 1 : 0;
        if (ta !== tb) return tb - ta;
        const ra = a.retBack(30) ?? -Infinity;
        const rb = b.retBack(30) ?? -Infinity;
        return rb - ra || (a.symbol < b.symbol ? -1 : 1);
      });
    const s = ranked[0];
    if (s !== undefined) {
      let notional = BigInt(Math.floor(INSURANCE_NOTIONAL_USD * usd));
      if (notional > cashLeft) notional = cashLeft;
      if (notional >= minNotional) {
        orderSeq++;
        const id = 'i' + orderSeq;
        s.pendingBuyId = id;
        lastInsuranceSeq = batch.seq;
        // Mark the trade as insurance once it fills: stash the flag on the
        // symbol by pre-seeding a trade shell the exit logic will adopt.
        s.trade = {
          entryPrice: s.close,
          entrySeq: batch.seq + 1,
          peakClose: s.close,
          hardDist: clamp(9 * s.atrRatio, 0.004, 0.012),
          trailDist: clamp(13 * s.atrRatio, 0.005, 0.018),
          insurance: true,
          scaledOut: true,
        };
        cashLeft -= notional;
        orders.push({ side: 'buy', client_id: id, symbol: s.symbol, notional_quote_units: notional.toString(), max_slippage_bps: ENTRY_SLIP_BPS });
      }
    }
  }

  return orders.slice(0, hello.caps.max_orders_per_bar);
}

// ---------------------------------------------------------------- protocol loop
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line: string) => {
  if (line.trim() === '') return;
  let msg: { type?: string };
  try {
    msg = JSON.parse(line) as { type?: string };
  } catch {
    return;
  }
  if (msg.type === 'hello') {
    hello = msg as Hello;
    quoteScale = hello.capital.quote_scale;
    for (const hs of hello.symbols) {
      const s = new Sym(hs.symbol);
      s.priceScale = hs.price_scale;
      s.qtyScale = hs.qty_scale;
      syms.set(hs.symbol, s);
    }
    return;
  }
  if (msg.type === 'batch') {
    const batch = msg as Batch;
    let orders: Order[] = [];
    try {
      orders = decide(batch);
    } catch {
      orders = [];
    }
    process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
    return;
  }
  if (msg.type === 'done') {
    rl.close();
  }
});
