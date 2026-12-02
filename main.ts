// Tokenized-stocks 24h race bot — agent-fun/bars-replay/v1, long only, four
// symbols (NVDAX, QQQX, SPYX, TSLAX). Adapted from the proven single-symbol
// BTC race core (EMA trend regime, pullback-reclaim + momentum-thrust
// entries, ATR spike gate, hard + trailing stops, depth-capped sizing) and
// rebuilt as a small portfolio:
//
//   - Per symbol: EMA(60)/EMA(240) trend, ATR(14) volatility, volatility-
//     scaled entry thresholds and stops (SPY moves ~7x slower than NVDA on
//     1-minute bars, so fixed percentages would misfire on both ends).
//   - Portfolio: at most 2 concurrent positions, strongest trend first
//     (score = EMA gap in ATR units + 30-bar momentum in sigma units), at
//     most one of the two index ETFs (SPYX/QQQX) at a time so the book is
//     not one beta bet in two wrappers. Sizes ~48% then ~42% of equity,
//     each capped by the 50% weight cap and by pool depth (~25 bps impact).
//   - Exits: volatility-scaled hard stop, trailing stop (tightened once a
//     trade is well in profit), debounced trend flip, close under EMA(240),
//     a 25-bar fade under EMA(60), and a stale-trade time stop.
//   - Guardrails: the race bar needs >= 20 filled trades and <= 25%
//     drawdown. Round-trip budgets per symbol normally clear 20 fills; a
//     late-window insurance rule adds small trend trades if the fill count
//     is short, and a drawdown brake halves then halts new risk as equity
//     falls from its peak.
//
// Deterministic: pure float math on bar data, fixed iteration order. No
// clock, no randomness, no I/O beyond the protocol lines on stdin/stdout.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------- parameters
const FAST_SPAN = 60;
const SLOW_SPAN = 240;
const ATR_SPAN = 14;
const MIN_BARS = 90; // bars of history per symbol before it can trade
const DIP_WINDOW = 20; // max bars under EMA(60) for a pullback reclaim
const FADE_BARS = 25; // bars under EMA(60) while holding -> fade exit
const BREAKOUT_BARS = 60; // close above the prior N closes -> breakout entry
const MIN_HOLD = 30; // bars before trend exits can fire
const STALE_BARS = 420; // time stop for a trade going nowhere
const COOLDOWN_BARS = 20;
const HARD_COOLDOWN_BARS = 60; // after a hard-stop exit
const MAX_RT_PER_SYMBOL = 7;
const MAX_POSITIONS = 2;
const LAST_ENTRY_SEQ = 1395; // window is 1,440 bars; entries fill next open
const PARTICIPATE_SEQ = 700; // from here, plain trend participation is allowed
const INSURANCE_SEQ = 1000; // from here, pace-check the filled-trade count
const MIN_TRADES_BAR = 20;
const WEIGHT_FIRST = 0.48; // of equity
const WEIGHT_SECOND = 0.42;
const WEIGHT_PARTICIPATE = 0.3;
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
}

class Sym {
  readonly symbol: string;
  priceScale = 7;
  qtyScale = 8;
  fast = new Ema(FAST_SPAN);
  slow = new Ema(SLOW_SPAN);
  atr = new Atr();
  atrRatioEma = new Ema(120); // slow average of ATR/price, for the spike gate
  closes: number[] = [];
  barsSeen = 0;
  prevGap: number | null = null;
  gapPrev: number | null = null; // gap as of the previous bar (for debounced exits)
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
    this.atr.step(h, l, c);
    this.trigger = false;
    this.trendUp = false;
    this.score = -Infinity;
    if (this.fast.value === null || this.slow.value === null || this.atr.value === null) return;
    this.atrRatio = this.atr.value / c;
    this.atrRatioEma.step(this.atrRatio);

    const gap = this.fast.value - this.slow.value;
    const gapPrev = this.prevGap;
    this.gapPrev = gapPrev;
    this.prevGap = gap;
    const retLong = this.retBack(SLOW_SPAN);
    this.trendUp = gap > 0 && c > this.slow.value && (retLong === null || retLong > 0);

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
    // Volatility-scaled momentum thrust: 30-bar move beyond ~1.1 sigma30.
    const sigma30 = (this.atrRatio * Math.sqrt(30)) / 1.4;
    const ret30 = this.retBack(30);
    const thrust = c > this.fast.value && ret30 !== null && ret30 > Math.max(0.0007, 1.1 * sigma30);
    // Breakout: close above every prior close of the last BREAKOUT_BARS bars.
    let breakout = false;
    if (c > this.fast.value && this.closes.length > BREAKOUT_BARS) {
      breakout = true;
      for (let i = this.closes.length - 1 - BREAKOUT_BARS; i < this.closes.length - 1; i++) {
        if (this.closes[i] >= c) { breakout = false; break; }
      }
    }
    this.trigger = crossUp || reclaim || thrust || breakout;
    const zGap = this.atr.value > 0 ? gap / this.atr.value : 0;
    const zMom = ret30 !== null && sigma30 > 0 ? ret30 / sigma30 : 0;
    this.score = zGap + 0.5 * zMom;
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
    if (!s.hasBar || s.fast.value === null || s.slow.value === null) continue;
    const c = s.close;
    if (s.trade === null) {
      const qty = BigInt(pos.qty);
      const cost = BigInt(pos.cost_quote_units);
      const perUnit = (Number(cost) / Number(qty)) * Math.pow(10, s.qtyScale + s.priceScale - quoteScale);
      s.trade = {
        entryPrice: perUnit > 0 ? perUnit : c,
        entrySeq: batch.seq,
        peakClose: c,
        hardDist: clamp(9 * s.atrRatio, 0.004, 0.012),
        trailDist: clamp(13 * s.atrRatio, 0.005, 0.018),
        insurance: false,
      };
    }
    const t = s.trade;
    if (c > t.peakClose) t.peakClose = c;
    const held = batch.seq - t.entrySeq;
    const gain = c / t.entryPrice - 1;
    const trail = gain >= 2.5 * t.hardDist ? t.trailDist * 0.65 : t.trailDist;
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
    } else if (held >= MIN_HOLD && gap < 0 && s.gapPrev !== null && s.gapPrev < 0) {
      exitSlip = TREND_EXIT_SLIP_BPS;
    } else if (held >= MIN_HOLD && c < s.slow.value) {
      exitSlip = TREND_EXIT_SLIP_BPS;
    } else if (held >= MIN_HOLD && s.barsBelowFast >= FADE_BARS) {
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
  for (const s of syms.values()) {
    if (!s.hasBar || s.barsSeen < MIN_BARS) continue;
    if (positionOf(batch, s.symbol) !== null || s.pendingBuyId !== null) continue;
    if (batch.seq < s.cooldownUntil) continue;
    if (s.roundTrips >= MAX_RT_PER_SYMBOL) continue;
    if (!s.trendUp || s.spiking()) continue;
    if (s.trigger) {
      cands.push({ s, weight: 0, insurance: false });
    } else if (batch.seq >= PARTICIPATE_SEQ && s.close > (s.fast.value ?? Infinity) && s.score > 2) {
      cands.push({ s, weight: WEIGHT_PARTICIPATE, insurance: false });
    }
  }
  cands.sort((a, b) => (b.s.score - a.s.score) || (a.s.symbol < b.s.symbol ? -1 : 1));

  for (const cand of cands) {
    if (slotsUsed >= MAX_POSITIONS) break;
    if (halted) break;
    const s = cand.s;
    if (INDEX_GROUP.has(s.symbol) && indexHeld) continue;
    const weight = (cand.weight > 0 ? cand.weight : slotsUsed === 0 ? WEIGHT_FIRST : WEIGHT_SECOND) * sizeScale;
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
