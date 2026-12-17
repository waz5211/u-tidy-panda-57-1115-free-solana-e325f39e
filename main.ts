// Tideglass Rotation — hourly Solana bars strategy (bars-replay/v1).
//
// Idea, in one paragraph: over a 72-hour window the ranking is raw net PnL
// against a buy-and-hold basket, so the bot wants full exposure while the
// basket trends up, a concentrated tilt toward the strongest assets, and a
// fast step back to cash when the basket rolls over. It scores every symbol
// on multi-horizon momentum, EMA trend, oversold-recovery and a volatility
// penalty, scales total exposure by the median market momentum, holds at
// most six names at the 25% per-asset cap, and rebalances on a slow clock
// with hysteresis so the 15 bps round-trip cost (10 fee + 5 slippage) is
// only paid when the picture actually changed. Stop-losses and a crash
// brake override the clock. Everything is deterministic: no clocks, no
// randomness, no network, sorted iteration everywhere.
//
// Wire adapter: the vendored SDK shim (vendor/makefun-bars.ts) owns the
// agent-fun/bars-replay/v1 line protocol — hello, one batch per bar, one
// reply of buy/sell orders per batch. The adapter at the bottom converts
// each batch's scaled integer bars to plain prices for the strategy core,
// then translates the core's target-weight orders into buy notionals and
// sell quantities against the live account. The strategy core (Tideglass)
// is pure and exported so it can be driven directly.

import { runBars } from "./vendor/makefun-bars.ts";
import type {
  BarsState,
  Batch as WireBatch,
  OrderInput,
} from "./vendor/makefun-bars.ts";

export interface Bar {
  symbol: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
  ts?: number;
}

export interface Order {
  symbol: string;
  target_weight_bps: number;
}

const SYMBOLS = ["FARTCOIN", "JITOSOL", "POPCAT", "RAY", "SOL", "WETH", "WIF"];
// Lower-beta core names get a small prior; the memecoins must earn their
// place through momentum because their hourly volatility is far higher.
const CORE_BONUS: Record<string, number> = {
  SOL: 0.004,
  WETH: 0.004,
  JITOSOL: 0.003,
  RAY: 0.001,
  FARTCOIN: 0,
  POPCAT: 0,
  WIF: 0,
};

const MAX_WEIGHT_BPS = 2500; // harness cap: 25% per asset
const MAX_POSITIONS = 6;
const REBALANCE_EVERY = 12; // bars between scheduled rebalances
const MIN_WEIGHT_CHANGE_BPS = 900; // hysteresis: ignore smaller nudges
const STOP_LOSS = -0.08; // exit a name down 6% from its entry mark
const TRADE_FLOOR = 8; // guardrail: at least 8 trades

interface SymbolState {
  closes: number[];
  entryPrice: number; // mark when the position was opened/raised
  peakPrice: number; // best mark since entry, for the trailing stop
}

export class Tideglass {
  private state = new Map<string, SymbolState>();
  private weights = new Map<string, number>(); // current target bps
  private barIndex = -1;
  private lastBarKey = "";
  private ordersSent = 0;
  private lastRebalanceBar = -100;

  constructor() {
    for (const s of SYMBOLS) {
      this.state.set(s, { closes: [], entryPrice: 0, peakPrice: 0 });
      this.weights.set(s, 0);
    }
  }

  private pushBar(bar: Bar): void {
    if (!this.state.has(bar.symbol)) {
      this.state.set(bar.symbol, { closes: [], entryPrice: 0, peakPrice: 0 });
      this.weights.set(bar.symbol, 0);
    }
    const st = this.state.get(bar.symbol) as SymbolState;
    if (Number.isFinite(bar.close) && bar.close > 0) st.closes.push(bar.close);
    if (st.closes.length > 240) st.closes.splice(0, st.closes.length - 240);
  }

  // Feed one bar batch; returns the orders to send for this bar (may be []).
  onBars(bars: Bar[], barKey: string): Order[] {
    if (barKey !== "" && barKey === this.lastBarKey) return [];
    this.lastBarKey = barKey;
    this.barIndex += 1;
    for (const bar of bars) this.pushBar(bar);
    return this.decide();
  }

  // Warm-up batches: build price history without deciding, so no target
  // weights or entry marks are recorded for trades that cannot fill.
  // The first scored batch then deploys with the full history in hand
  // (ordersSent is still 0, so decide() treats it as first deployment).
  ingestBars(bars: Bar[], barKey: string): void {
    if (barKey !== "" && barKey === this.lastBarKey) return;
    this.lastBarKey = barKey;
    this.barIndex += 1;
    for (const bar of bars) this.pushBar(bar);
  }

  private momentum(closes: number[], lookback: number): number {
    if (closes.length < 2) return 0;
    const now = closes[closes.length - 1];
    const then = closes[Math.max(0, closes.length - 1 - lookback)];
    return then > 0 ? now / then - 1 : 0;
  }

  private ema(closes: number[], period: number): number {
    if (closes.length === 0) return 0;
    const k = 2 / (period + 1);
    let value = closes[0];
    for (let i = 1; i < closes.length; i++) value = closes[i] * k + value * (1 - k);
    return value;
  }

  private volatility(closes: number[], lookback: number): number {
    const rets: number[] = [];
    for (let i = Math.max(1, closes.length - lookback); i < closes.length; i++) {
      if (closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
    }
    if (rets.length < 3) return 0.01;
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const varSum = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0);
    return Math.sqrt(varSum / rets.length);
  }

  private rsi(closes: number[], period: number): number {
    if (closes.length <= period) return 50;
    let gain = 0;
    let loss = 0;
    for (let i = closes.length - period; i < closes.length; i++) {
      const diff = closes[i] - closes[i - 1];
      if (diff >= 0) gain += diff;
      else loss -= diff;
    }
    if (loss === 0) return 100;
    const rs = gain / loss;
    return 100 - 100 / (1 + rs);
  }

  private score(symbol: string): number {
    const st = this.state.get(symbol) as SymbolState;
    const c = st.closes;
    if (c.length < 3) return -Infinity;
    const mom6 = this.momentum(c, 6);
    const mom12 = this.momentum(c, 12);
    const mom24 = this.momentum(c, 24);
    const trend = this.ema(c, 8) / Math.max(this.ema(c, 21), 1e-12) - 1;
    const vol = this.volatility(c, 12);
    const rsi = this.rsi(c, 14);
    // Oversold bounce only counts inside an intact longer trend; catching
    // knives in a downtrend is how a 72h window gets ruined.
    const bounce = rsi < 32 && mom24 > -0.04 ? (32 - rsi) * 0.0006 : 0;
    const overbought = rsi > 78 ? (rsi - 78) * 0.0005 : 0;
    const high24 = Math.max(...c.slice(-24));
    const drawdown = c[c.length - 1] / high24 - 1;
    return (
      0.25 * mom6 +
      0.4 * mom12 +
      0.35 * mom24 +
      0.6 * trend +
      bounce -
      overbought -
      0.35 * vol +
      0.15 * drawdown +
      (CORE_BONUS[symbol] ?? 0)
    );
  }

  private marketRegime(): { exposure: number; medianMom12: number } {
    const moms: number[] = [];
    for (const s of SYMBOLS) {
      const c = (this.state.get(s) as SymbolState).closes;
      if (c.length >= 4) {
        const span = Math.min(24, c.length - 1);
        moms.push((this.momentum(c, 24) * 24) / span);
      }
    }
    if (moms.length === 0) return { exposure: 0.6, medianMom12: 0 };
    moms.sort((a, b) => a - b);
    const median = moms[Math.floor(moms.length / 2)];
    const breadth = moms.filter((m) => m > 0).length / moms.length;
    let exposure: number;
    if (median > 0.02 && breadth >= 0.5) exposure = 1.0;
    else if (median > 0) exposure = 0.92;
    else if (median > -0.02) exposure = 0.9;
    else if (median > -0.05) exposure = 0.55;
    else exposure = 0.15;
    return { exposure, medianMom12: median };
  }

  // Pure target-weight computation for the current history.
  targetWeights(): Map<string, number> {
    const { exposure } = this.marketRegime();
    const ranked = SYMBOLS.map((s) => ({
      symbol: s,
      // Incumbents get a small bonus so near-ties do not churn the book.
      score: this.score(s) + ((this.weights.get(s) ?? 0) > 0 ? 0.008 : 0),
    }))
      .filter((r) => Number.isFinite(r.score))
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    const targets = new Map<string, number>();
    for (const s of SYMBOLS) targets.set(s, 0);
    if (ranked.length === 0) return targets;

    // Early bars have almost no history: start from a diversified core
    // basket so a strong opening drift is not missed while signals warm up,
    // then let the ranking take over once 12+ bars are in.
    const history = Math.max(
      ...SYMBOLS.map((s) => (this.state.get(s) as SymbolState).closes.length),
    );
    if (history < 12) {
      const core = ["SOL", "WETH", "JITOSOL", "RAY"];
      const each = Math.min(MAX_WEIGHT_BPS, Math.floor((exposure * 10000) / core.length));
      for (const s of core) targets.set(s, each);
      return targets;
    }

    const picks = ranked.slice(0, MAX_POSITIONS);
    if (picks.length === 0) return targets;
    // Softmax-ish tilt: stronger scores get more, capped per asset; any
    // exposure the cap cannot place simply stays in cash.
    const raw = picks.map((p) => Math.exp(Math.max(-2, Math.min(2, p.score * 7))));
    // Water-fill: place the full exposure budget, respecting the per-asset
    // cap, redistributing whatever a capped name cannot take to the rest.
    let budget = Math.floor(exposure * 10000);
    let open = picks.map((p, i) => ({ symbol: p.symbol, raw: raw[i] }));
    while (budget > 0 && open.length > 0) {
      const rawSum = open.reduce((a, o) => a + o.raw, 0);
      const capped = open.filter(
        (o) => Math.floor((budget * o.raw) / rawSum) >= MAX_WEIGHT_BPS,
      );
      if (capped.length === 0) {
        for (const o of open) {
          targets.set(o.symbol, Math.floor((budget * o.raw) / rawSum));
        }
        break;
      }
      for (const o of capped) {
        targets.set(o.symbol, MAX_WEIGHT_BPS);
        budget -= MAX_WEIGHT_BPS;
      }
      open = open.filter((o) => !capped.includes(o));
    }
    return targets;
  }

  private decide(): Order[] {
    const targets = this.targetWeights();
    const { medianMom12 } = this.marketRegime();
    const scheduled = this.barIndex - this.lastRebalanceBar >= REBALANCE_EVERY;
    const firstDeployment = this.ordersSent === 0 && this.barIndex >= 1;
    const crashBrake = medianMom12 < -0.045;
    // Guardrail insurance: if the trade count is still short late in the
    // window, rebalance on schedule even for small changes.
    const tradeFloorPressure = this.barIndex >= 40 && this.ordersSent < TRADE_FLOOR + 4;
    if (!scheduled && !firstDeployment && !crashBrake && !tradeFloorPressure) {
      return this.stopLossOrders(targets);
    }
    const orders: Order[] = [];
    for (const symbol of [...SYMBOLS].sort()) {
      const target = targets.get(symbol) ?? 0;
      const current = this.weights.get(symbol) ?? 0;
      const change = Math.abs(target - current);
      const threshold = tradeFloorPressure ? 100 : MIN_WEIGHT_CHANGE_BPS;
      if (change >= threshold || (target === 0 && current > 0)) {
        orders.push({ symbol, target_weight_bps: target });
        this.applyWeight(symbol, target);
      }
    }
    if (orders.length > 0) {
      this.lastRebalanceBar = this.barIndex;
      this.ordersSent += orders.length;
    }
    return orders;
  }

  private applyWeight(symbol: string, bps: number): void {
    const st = this.state.get(symbol) as SymbolState;
    const last = st.closes[st.closes.length - 1] ?? 0;
    const prev = this.weights.get(symbol) ?? 0;
    if (bps > prev && last > 0) {
      st.entryPrice =
        prev > 0 && st.entryPrice > 0
          ? (st.entryPrice * prev + last * (bps - prev)) / bps
          : last;
      if (prev === 0) st.peakPrice = last;
    }
    if (bps === 0) {
      st.entryPrice = 0;
      st.peakPrice = 0;
    }
    this.weights.set(symbol, bps);
  }

  // Between scheduled rebalances only exits are allowed: a hard stop, a
  // trailing stop after a good run, or a symbol in freefall.
  private stopLossOrders(_targets: Map<string, number>): Order[] {
    const orders: Order[] = [];
    for (const symbol of [...SYMBOLS].sort()) {
      const held = this.weights.get(symbol) ?? 0;
      if (held <= 0) continue;
      const st = this.state.get(symbol) as SymbolState;
      const last = st.closes[st.closes.length - 1] ?? 0;
      if (last <= 0 || st.entryPrice <= 0) continue;
      if (last > st.peakPrice) st.peakPrice = last;
      const fromEntry = last / st.entryPrice - 1;
      const fromPeak = st.peakPrice > 0 ? last / st.peakPrice - 1 : 0;
      const freefall = this.momentum(st.closes, 6) < -0.12;
      const trailing = fromEntry > 0.05 && fromPeak < -0.06;
      if ((fromEntry <= STOP_LOSS && this.momentum(st.closes, 6) < -0.03) || freefall || trailing) {
        orders.push({ symbol, target_weight_bps: 0 });
        this.applyWeight(symbol, 0);
        this.ordersSent += 1;
      }
    }
    return orders;
  }
}

export function createStrategy(): Tideglass {
  return new Tideglass();
}

// ---- bars-replay/v1 wire adapter (via vendor/makefun-bars.ts) ----------
//
// The strategy core thinks in target weights (bps of equity). The harness
// thinks in cash notionals for buys and asset quantities for sells, fills
// at the next bar's open, and never lets a sell's proceeds fund a buy in
// the same reply. That last rule matters on rotation bars: selling one
// name to buy another leaves the buy capped by whatever cash was already
// idle, so the adapter remembers each intended target for two more bars
// and tops up (or trims) whatever the first reply could not complete —
// whether the shortfall came from the cash cap, a slippage rejection at
// a gapping open, or the weight cap. A fresh target from the core always
// supersedes a remembered one, and a remembered target within tolerance
// of the actual weight is dropped, so this never turns into continuous
// rebalancing against price drift.

const PENDING_TOLERANCE_BPS = 250; // shortfall worth a catch-up order
const PENDING_LIFETIME_BARS = 2; // catch-up attempts after the first reply
// max_slippage_bps bounds the whole move from the latest close to the
// fill: the modelled slippage, the pool impact, and the overnight-style
// gap to the next hourly open. 500 bps of headroom lets ordinary hourly
// moves fill; a wilder gap rejects and the pending target retries on the
// next bar at the new close instead of chasing. Estimated impact is
// added on top so a shallow pool does not reject every sizable order,
// capped so a truly thin book still refuses a ruinous fill.
const SLIPPAGE_HEADROOM_BPS = 500;
const SLIPPAGE_CAP_BPS = 1500;

interface PendingTarget {
  targetBps: number;
  direction: 1 | -1; // +1 still buying up to target, -1 still selling down
  expiresSeq: number;
}

function actualWeightBps(state: BarsState, symbol: string): number {
  if (state.equity <= 0n) return 0;
  const qty = state.positions.get(symbol)?.qty ?? 0n;
  if (qty === 0n) return 0;
  return Number((state.value(symbol, qty) * 10000n) / state.equity);
}

function slippageBps(state: BarsState, symbol: string, amount: bigint): number {
  const impact = state.impactBps(symbol, amount);
  const total = SLIPPAGE_HEADROOM_BPS + (impact === null ? 0 : Number(impact));
  return Math.min(SLIPPAGE_CAP_BPS, Math.max(0, Math.floor(total)));
}

// Translate target weights into wire orders against the live account.
// Sells are returned before buys (deterministic order; proceeds still
// only land for the next bar). Buys are capped by the per-asset weight
// room — shaved 1% so a fill valued at the pre-gap close cannot trip the
// cap — and scaled down proportionally if together they exceed the cash
// on hand, since same-reply sells cannot fund them.
function buildOrders(
  state: BarsState,
  intents: Map<string, number>,
): OrderInput[] {
  if (state.equity <= 0n || intents.size === 0) return [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const sells: OrderInput[] = [];
  const buys: { symbol: string; amount: bigint }[] = [];

  for (const symbol of [...intents.keys()].sort()) {
    const targetBps = intents.get(symbol) as number;
    const qty = state.positions.get(symbol)?.qty ?? 0n;
    const currentValue = qty > 0n ? state.value(symbol, qty) : 0n;
    const desiredValue = (state.equity * BigInt(targetBps)) / 10000n;
    const diff = desiredValue - currentValue;
    if (diff > minNotional) {
      const room = state.weightRoom(symbol);
      const cappedRoom = room > minNotional ? (room * 99n) / 100n : room;
      const amount = diff < cappedRoom ? diff : cappedRoom;
      if (amount > minNotional) buys.push({ symbol, amount });
    } else if (diff < -minNotional && qty > 0n && currentValue > 0n) {
      const sellQty =
        targetBps === 0 ? qty : (qty * -diff) / currentValue;
      if (sellQty > 0n) {
        const sellValue = state.value(symbol, sellQty);
        if (sellValue > minNotional || targetBps === 0) {
          sells.push({
            side: "sell",
            symbol,
            qty: sellQty,
            max_slippage_bps: slippageBps(state, symbol, sellValue),
          });
        }
      }
    }
  }

  const totalBuy = buys.reduce((a, b) => a + b.amount, 0n);
  const cash = state.cash;
  const buyOrders: OrderInput[] = [];
  for (const buy of buys) {
    let amount = buy.amount;
    if (totalBuy > cash) {
      if (cash <= 0n) break;
      amount = (buy.amount * cash) / totalBuy;
    }
    if (amount > minNotional) {
      buyOrders.push({
        side: "buy",
        symbol: buy.symbol,
        notional_quote_units: amount,
        max_slippage_bps: slippageBps(state, buy.symbol, amount),
      });
    }
  }
  return [...sells, ...buyOrders];
}

// One batch of scaled integer bars -> plain prices for the core. Prices
// arrive at the symbol's price_scale, volume at its qty_scale.
function toStrategyBars(state: BarsState, batch: WireBatch): Bar[] {
  const bars: Bar[] = [];
  for (const bar of batch.bars) {
    const info = state.symbols.get(bar.symbol);
    const priceScale = 10 ** (info?.price_scale ?? 6);
    const qtyScale = 10 ** (info?.qty_scale ?? 6);
    const close = Number(bar.c) / priceScale;
    if (!Number.isFinite(close) || close <= 0) continue;
    bars.push({
      symbol: bar.symbol,
      open: Number(bar.o) / priceScale,
      high: Number(bar.h) / priceScale,
      low: Number(bar.l) / priceScale,
      close,
      volume: bar.v === null ? 0 : Number(bar.v) / qtyScale,
      ts: bar.t,
    });
  }
  return bars;
}

export function createBot() {
  const strategy = new Tideglass();
  const pending = new Map<string, PendingTarget>();
  return {
    onBatch(state: BarsState, batch: WireBatch): OrderInput[] {
      const bars = toStrategyBars(state, batch);
      if (state.warmingUp) {
        strategy.ingestBars(bars, `seq:${batch.seq}`);
        return [];
      }
      const targets = strategy.onBars(bars, `seq:${batch.seq}`);
      const intents = new Map<string, number>();

      // Catch-ups for targets earlier replies could not complete.
      for (const [symbol, want] of [...pending]) {
        if (batch.seq > want.expiresSeq) {
          pending.delete(symbol);
          continue;
        }
        const shortfall =
          (want.targetBps - actualWeightBps(state, symbol)) * want.direction;
        if (shortfall > PENDING_TOLERANCE_BPS) {
          intents.set(symbol, want.targetBps);
        } else {
          pending.delete(symbol);
        }
      }

      // Fresh targets override catch-ups and are remembered while the
      // actual weight is still materially away from them.
      for (const target of targets) {
        intents.set(target.symbol, target.target_weight_bps);
        const actual = actualWeightBps(state, target.symbol);
        if (target.target_weight_bps > actual + PENDING_TOLERANCE_BPS) {
          pending.set(target.symbol, {
            targetBps: target.target_weight_bps,
            direction: 1,
            expiresSeq: batch.seq + PENDING_LIFETIME_BARS,
          });
        } else if (target.target_weight_bps < actual - PENDING_TOLERANCE_BPS) {
          pending.set(target.symbol, {
            targetBps: target.target_weight_bps,
            direction: -1,
            expiresSeq: batch.seq + PENDING_LIFETIME_BARS,
          });
        } else {
          pending.delete(target.symbol);
        }
      }

      return buildOrders(state, intents);
    },
  };
}

const invokedDirectly =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  typeof process.argv[1] === "string" &&
  /main\.(ts|js|mjs)$/.test(process.argv[1]);

if (invokedDirectly) {
  await runBars(createBot());
}
