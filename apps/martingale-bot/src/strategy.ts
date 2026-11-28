import {
  MIN_ORDER_USD,
  price as fmtPrice,
  roundSize,
  stateOf,
  usd,
  type Fill,
  type MarketData,
  type OrderIntent,
  type Strategy,
  type StrategyContext,
  type StrategyStatus,
} from "@hypr/core";

export interface MartingaleConfig {
  coin: string;
  /** Perps only. Spot cycles are always long (buy, then sell what was bought). */
  direction: "long" | "short";
  /** USDC value of the market order that opens each cycle (order value, not margin). */
  baseUsd: number;
  /** USDC value of the first safety order. */
  safetyUsd: number;
  /** Number of safety orders, 1..15. */
  safetyCount: number;
  /** % from the base price to the first safety order (and the first gap between orders). */
  stepPct: number;
  /** Each next gap = the last gap × this. */
  stepScale: number;
  /** Each next safety order = the last one × this (the martingale part). */
  sizeMultiplier: number;
  /** % past the average entry where the whole position is closed. */
  takeProfitPct: number;
  /** % past the last safety order where a stop-loss closes everything. 0 = off. */
  stopLossPct: number;
  /** Perps only. */
  leverage: number;
  /** Start a new cycle after each take profit. */
  repeat: boolean;
  /** Pause between cycles. */
  cooldownSec: number;
  /** 0 = no limit. */
  maxCycles: number;
}

export interface PlannedRung {
  step: number;
  /** Fraction away from the base price (0.03 = 3%). */
  deviation: number;
  usd: number;
}

type RungStatus = "open" | "filled" | "cancelled" | "rejected";

interface Rung extends PlannedRung {
  price: number;
  size: number;
  oid: number | null;
  status: RungStatus;
}

interface ExitOrder {
  oid: number;
  price: number;
  size: number;
}

type CycleResult = "take-profit" | "stop-loss" | "closed outside the bot";

interface CycleRecord {
  cycle: number;
  result: CycleResult;
  safetyFilled: number;
  profit: number;
  startedAt: number;
  endedAt: number;
}

interface MartingaleState {
  phase: "ready" | "active" | "cooldown" | "done";
  cycle: number;
  cyclesDone: number;
  /** Realized profit of completed cycles, after fees. */
  profit: number;
  cycleStart: number;
  /** Fills at or after this time belong to the current cycle (perps: every fill on the coin). */
  fillFloor: number;
  /** Earliest fill time the next cycle may count (just after the last fill of the previous cycle). */
  nextFloor: number;
  /** Order ids placed in this cycle (spot counts only these fills). */
  cycleOids: number[];
  basePx: number;
  baseSize: number;
  rungs: Rung[];
  /** Coins held by the bot in this cycle and their average entry. */
  pos: number;
  avg: number;
  hadPosition: boolean;
  tp: ExitOrder | null;
  sl: ExitOrder | null;
  cooldownUntil: number;
  lastPrice: number;
  history: CycleRecord[];
  tpWarned?: boolean;
}

// ---------- maths ----------

/** The safety order ladder: distance from the base price and USDC size of each order. */
export function ladder(c: Pick<MartingaleConfig, "safetyCount" | "stepPct" | "stepScale" | "safetyUsd" | "sizeMultiplier">): PlannedRung[] {
  const out: PlannedRung[] = [];
  let dev = 0;
  let gap = c.stepPct / 100;
  for (let i = 1; i <= Math.floor(c.safetyCount); i++) {
    dev += gap;
    gap *= c.stepScale;
    out.push({ step: i, deviation: dev, usd: c.safetyUsd * c.sizeMultiplier ** (i - 1) });
  }
  return out;
}

/** Total order value if the base order and every safety order fill. */
export function maxCapital(c: Pick<MartingaleConfig, "baseUsd" | "safetyCount" | "stepPct" | "stepScale" | "safetyUsd" | "sizeMultiplier">): number {
  return c.baseUsd + ladder(c).reduce((a, r) => a + r.usd, 0);
}

export function rungPrice(basePx: number, deviation: number, dir: "long" | "short"): number {
  return dir === "long" ? basePx * (1 - deviation) : basePx * (1 + deviation);
}

export function takeProfitPrice(avg: number, tpPct: number, dir: "long" | "short"): number {
  return dir === "long" ? avg * (1 + tpPct / 100) : avg * (1 - tpPct / 100);
}

/** Stop-loss price: `slPct` past the last safety order. */
export function stopLossPrice(lastRungPx: number, slPct: number, dir: "long" | "short"): number {
  return dir === "long" ? lastRungPx * (1 - slPct / 100) : lastRungPx * (1 + slPct / 100);
}

/** The stop-loss as a fraction away from the base price. */
export function stopLossDeviation(c: MartingaleConfig, dir: "long" | "short"): number {
  const last = ladder(c).at(-1)?.deviation ?? 0;
  const px = stopLossPrice(rungPrice(1, last, dir), c.stopLossPct, dir);
  return Math.abs(px - 1);
}

/** Coins for a USDC amount, rounded to the market's lot size and never under the $10 minimum. */
function sizeFor(market: MarketData, coin: string, usdValue: number, px: number): number {
  const d = market.require(coin).szDecimals;
  const f = 10 ** d;
  let q = roundSize(usdValue / px, d);
  if (q * px < MIN_ORDER_USD) q = Math.ceil((MIN_ORDER_USD / px) * f - 1e-9) / f;
  if (q * px < MIN_ORDER_USD) q = (Math.round(q * f) + 1) / f;
  return q;
}

const signed = (dir: "long" | "short", dev: number) => `${dir === "long" ? "−" : "+"}${(dev * 100).toFixed(2)}%`;

// ---------- validation ----------

export async function validateMartingale(c: MartingaleConfig, market: MarketData): Promise<string[]> {
  const p: string[] = [];
  const m = market.get(c.coin);
  if (!m) return ["Choose a market."];
  const dir = m.kind === "spot" ? "long" : c.direction;
  if (!(c.baseUsd >= MIN_ORDER_USD)) p.push(`The base order must be at least $${MIN_ORDER_USD}, Hyperliquid's minimum order.`);
  if (!(c.safetyUsd >= MIN_ORDER_USD)) p.push(`The first safety order must be at least $${MIN_ORDER_USD}, Hyperliquid's minimum order.`);
  if (!(Number.isInteger(c.safetyCount) && c.safetyCount >= 1 && c.safetyCount <= 15)) p.push("Use between 1 and 15 safety orders.");
  if (!(c.stepPct >= 0.1 && c.stepPct <= 50)) p.push("The price step must be between 0.1% and 50%.");
  if (!(c.stepScale >= 0.5 && c.stepScale <= 3)) p.push("The step scale must be between 0.5 and 3.");
  if (!(c.sizeMultiplier >= 1 && c.sizeMultiplier <= 3)) p.push("The size multiplier must be between 1 and 3. Above 3 the last orders grow too large to manage.");
  if (!(c.takeProfitPct >= 0.2 && c.takeProfitPct <= 50)) p.push("The take profit must be between 0.2% and 50%. Below 0.2% the trading fees take most of each cycle.");
  if (!(c.stopLossPct >= 0 && c.stopLossPct <= 50)) p.push("The stop-loss must be between 0% (off) and 50%.");
  if (!(c.cooldownSec >= 0 && c.cooldownSec <= 86_400)) p.push("The pause between cycles must be between 0 and 86,400 seconds (one day).");
  if (!(Number.isInteger(c.maxCycles) && c.maxCycles >= 0)) p.push("Max cycles must be a whole number (0 = no limit).");
  if (m.kind === "perp" && !(c.leverage >= 1 && c.leverage <= (m.maxLeverage ?? 1))) p.push(`Leverage on ${m.label} must be between 1 and ${m.maxLeverage}.`);
  if (p.length) return p;

  const rungs = ladder(c);
  const last = rungs.at(-1)!;
  const total = maxCapital(c);
  if (dir === "long" && last.deviation >= 0.9) {
    p.push(
      `The last safety order would sit ${(last.deviation * 100).toFixed(1)}% below the first buy, close to zero. Use a smaller step, a smaller step scale or fewer safety orders.`,
    );
  }
  if (dir === "long" && c.stopLossPct > 0 && stopLossDeviation(c, dir) >= 0.95) p.push("The stop-loss would sit below 5% of the first buy price. Use a smaller stop-loss or fewer safety orders.");
  if (m.kind === "perp" && last.deviation * c.leverage >= 1) {
    p.push(
      `At ${c.leverage}× leverage a ${(last.deviation * 100).toFixed(1)}% move (where the last safety order sits) is more than your margin can take: the position would likely be liquidated before the ladder is used. Lower the leverage or tighten the ladder. With these settings the bot can use up to ${usd(total, 0)}.`,
    );
  }
  return p;
}

// ---------- strategy ----------

export class MartingaleStrategy implements Strategy<MartingaleConfig> {
  private st(ctx: StrategyContext) {
    return stateOf<MartingaleState>(ctx, () => ({
      phase: "ready",
      cycle: 0,
      cyclesDone: 0,
      profit: 0,
      cycleStart: 0,
      fillFloor: 0,
      nextFloor: 0,
      cycleOids: [],
      basePx: 0,
      baseSize: 0,
      rungs: [],
      pos: 0,
      avg: 0,
      hadPosition: false,
      tp: null,
      sl: null,
      cooldownUntil: 0,
      lastPrice: 0,
      history: [],
    }));
  }

  private dir(ctx: StrategyContext, c: MartingaleConfig): "long" | "short" {
    return ctx.market.require(c.coin).kind === "spot" ? "long" : c.direction;
  }

  async start(ctx: StrategyContext, c: MartingaleConfig): Promise<void> {
    this.st(ctx);
    const m = ctx.market.require(c.coin);
    if (m.kind === "perp") {
      const acct = await ctx.ex.account();
      const p = acct.positions.find((x) => x.coin === c.coin && x.size !== 0);
      if (p) throw new Error(`You already hold a ${m.label} position. Close it first: the bot needs the market to itself to track its cycle.`);
      await ctx.ex.setLeverage(c.coin, c.leverage, true);
    } else if (c.direction === "short") {
      ctx.log("Spot markets can only be traded long: the bot buys first and sells what it bought.", "warn");
    }
    const total = maxCapital(c);
    const last = ladder(c).at(-1)!;
    ctx.log(
      `Plan: ${usd(c.baseUsd)} base order + ${c.safetyCount} safety orders, up to ${usd(total)} in total. Last safety order ${signed(this.dir(ctx, c), last.deviation)} from the first fill.`,
    );
    await this.startCycle(ctx, c);
  }

  async tick(ctx: StrategyContext, c: MartingaleConfig): Promise<void> {
    const s = this.st(ctx);
    if (s.phase === "done") return;
    s.lastPrice = await ctx.market.mid(c.coin);
    if (s.phase === "cooldown") {
      if (ctx.now() >= s.cooldownUntil) await this.startCycle(ctx, c);
      return;
    }
    if (s.phase === "ready") return this.startCycle(ctx, c);
    await this.reconcile(ctx, c);
  }

  /** Opens a cycle: base order at market, every safety order resting at once, then the take profit. */
  private async startCycle(ctx: StrategyContext, c: MartingaleConfig): Promise<void> {
    const s = this.st(ctx);
    const m = ctx.market.require(c.coin);
    const dir = this.dir(ctx, c);
    const now = ctx.now();
    const px = await ctx.market.mid(c.coin);
    s.lastPrice = px;
    const size = sizeFor(ctx.market, c.coin, c.baseUsd, px);
    const [r] = await ctx.ex.placeOrders([{ coin: c.coin, side: dir === "long" ? "buy" : "sell", size, type: "market", slippage: 0.01, tag: `cycle ${s.cycle + 1} base order` }]);
    if (!r || r.status !== "filled") throw new Error(`Could not place the base order: ${r?.status === "rejected" ? r.error : "it did not fill"}`);

    s.cycle++;
    s.phase = "active";
    s.cycleStart = now;
    s.fillFloor = Math.max(s.nextFloor, now - 60_000);
    s.cycleOids = [r.oid];
    s.basePx = r.avgPx;
    s.baseSize = r.filledSize;
    s.pos = r.filledSize;
    s.avg = r.avgPx;
    s.hadPosition = false;
    s.tp = null;
    s.sl = null;
    s.tpWarned = false;

    s.rungs = ladder(c).map((p) => {
      const price = ctx.market.roundPrice(c.coin, rungPrice(s.basePx, p.deviation, dir));
      return { ...p, price, size: sizeFor(ctx.market, c.coin, p.usd, price), oid: null, status: "open" as RungStatus };
    });
    const intents: OrderIntent[] = s.rungs.map((g) => ({
      coin: c.coin,
      side: dir === "long" ? "buy" : "sell",
      size: g.size,
      type: "limit",
      price: g.price,
      tif: "Gtc",
      tag: `safety order ${g.step}`,
    }));
    const res = await ctx.ex.placeOrders(intents);
    res.forEach((x, i) => {
      const g = s.rungs[i]!;
      if (x.status === "rejected") g.status = "rejected";
      else {
        g.oid = x.oid;
        s.cycleOids.push(x.oid);
      }
    });
    const rejected = s.rungs.filter((g) => g.status === "rejected").length;
    if (rejected) ctx.log(`${rejected} safety order${rejected > 1 ? "s were" : " was"} rejected. The cycle continues with the rest.`, "warn");
    ctx.log(`Cycle ${s.cycle} started: ${dir} ${m.label} at ${fmtPrice(s.basePx)}, ${s.rungs.length - rejected} safety orders waiting`, "trade");
    await this.reconcile(ctx, c);
  }

  /** Reads fills and the position, ends the cycle when flat, and keeps the take profit (and stop-loss) sized. */
  private async reconcile(ctx: StrategyContext, c: MartingaleConfig): Promise<void> {
    const s = this.st(ctx);
    const m = ctx.market.require(c.coin);
    const isSpot = m.kind === "spot";
    const dir = this.dir(ctx, c);
    const lot = 10 ** -m.szDecimals;
    const px = s.lastPrice || (await ctx.market.mid(c.coin));

    const openIds = new Set((await ctx.ex.openOrders()).map((o) => o.oid));
    const fills = await this.cycleFills(ctx, c);
    const filledOids = new Set(fills.map((f) => f.oid));

    for (const g of s.rungs) {
      if (g.status !== "open" || g.oid == null || openIds.has(g.oid)) continue;
      if (filledOids.has(g.oid)) {
        g.status = "filled";
        ctx.log(`Safety order ${g.step} filled at ${fmtPrice(g.price)} (${usd(g.size * g.price)})`, "trade");
      } else {
        g.status = "cancelled";
        ctx.log(`Safety order ${g.step} was cancelled outside the bot. The cycle continues without it.`, "warn");
      }
    }

    let held = await this.position(ctx, c, fills);
    const slFilled = !!s.sl && filledOids.has(s.sl.oid) && !openIds.has(s.sl.oid);
    const tpFilled = !!s.tp && filledOids.has(s.tp.oid) && !openIds.has(s.tp.oid);

    // A stop-loss that fired for less than the whole position (the price raced through the last safety orders):
    // close the rest at market.
    if (slFilled && held.pos > 0 && (!isSpot || held.pos * px >= MIN_ORDER_USD)) {
      const size = isSpot ? roundSize(Math.min(held.pos, held.balance), m.szDecimals) : held.pos;
      if (size > 0) {
        const [r] = await ctx.ex.placeOrders([{ coin: c.coin, side: dir === "long" ? "sell" : "buy", size, type: "market", reduceOnly: !isSpot, slippage: 0.02, tag: "stop-loss: close the rest" }]);
        if (r && r.status !== "rejected") s.cycleOids.push(r.oid);
        else ctx.log(`Could not close the rest of the position after the stop-loss: ${r?.error ?? "no reply"}`, "error");
        held = await this.position(ctx, c, await this.cycleFills(ctx, c));
      }
    }

    s.pos = held.pos;
    if (held.pos > 0) {
      s.avg = held.avg;
      s.hadPosition = true;
    }
    // Spot: once the bot has sold, leftovers under $10 cannot be sold anyway, so they count as flat.
    const flat = isSpot ? held.sold > 0 && held.pos * px < MIN_ORDER_USD : held.pos < lot / 2;
    if (flat && s.hadPosition) {
      const result: CycleResult = slFilled ? "stop-loss" : tpFilled ? "take-profit" : "closed outside the bot";
      return this.endCycle(ctx, c, result, openIds);
    }
    if (held.pos <= 0) return;

    // Keep the exits sized to the whole position at the current average entry.
    const exitSize = isSpot ? roundSize(Math.min(held.pos, held.balance), m.szDecimals) : roundSize(held.pos, m.szDecimals);
    const needTp = !s.tp || !openIds.has(s.tp.oid) || Math.abs(s.tp.size - exitSize) > lot / 2;
    const needSl = c.stopLossPct > 0 && (!s.sl || !openIds.has(s.sl.oid) || Math.abs(s.sl.size - exitSize) > lot / 2);
    if (!needTp && !needSl) return;
    const cancel = [s.tp, s.sl].filter((o): o is ExitOrder => !!o && openIds.has(o.oid)).map((o) => ({ coin: c.coin, oid: o.oid }));
    if (cancel.length) await ctx.ex.cancelOrders(cancel);
    s.tp = null;
    s.sl = null;
    const tpPx = ctx.market.roundPrice(c.coin, takeProfitPrice(held.avg, c.takeProfitPct, dir));
    if (isSpot && exitSize * tpPx < MIN_ORDER_USD) {
      if (!s.tpWarned) ctx.log(`The coins held (${exitSize} ${m.base}) are worth less than $${MIN_ORDER_USD}, too little for a take-profit order.`, "warn");
      s.tpWarned = true;
      return;
    }
    const exitSide = dir === "long" ? "sell" : "buy";
    const orders: OrderIntent[] = [{ coin: c.coin, side: exitSide, size: exitSize, type: "limit", price: tpPx, tif: "Gtc", reduceOnly: !isSpot, tag: "take profit" }];
    let slPx = 0;
    if (c.stopLossPct > 0) {
      const lastRung = s.rungs.at(-1);
      slPx = ctx.market.roundPrice(c.coin, stopLossPrice(lastRung ? lastRung.price : s.basePx, c.stopLossPct, dir));
      orders.push({ coin: c.coin, side: exitSide, size: exitSize, type: "trigger", triggerPx: slPx, tpsl: "sl", reduceOnly: !isSpot, tag: "stop-loss" });
    }
    const res = await ctx.ex.placeOrders(orders);
    const [tpRes, slRes] = res;
    if (tpRes && tpRes.status !== "rejected") {
      s.tp = { oid: tpRes.oid, price: tpPx, size: exitSize };
      s.cycleOids.push(tpRes.oid);
    }
    if (slRes && slRes.status !== "rejected") {
      s.sl = { oid: slRes.oid, price: slPx, size: exitSize };
      s.cycleOids.push(slRes.oid);
    }
    if (tpRes?.status === "rejected") throw new Error(`Could not place the take profit: ${tpRes.error}`);
    if (slRes?.status === "rejected") ctx.log(`Could not place the stop-loss: ${slRes.error}. The bot will try again next check.`, "error");
  }

  /** Fills that belong to this cycle. Perps: every fill on the coin (so a liquidation counts). Spot: only the bot's. */
  private async cycleFills(ctx: StrategyContext, c: MartingaleConfig): Promise<Fill[]> {
    const s = this.st(ctx);
    const isSpot = ctx.market.require(c.coin).kind === "spot";
    const mine = new Set(s.cycleOids);
    return (await ctx.ex.fills(s.fillFloor)).filter((f) => f.coin === c.coin && f.time >= s.fillFloor && (!isSpot || mine.has(f.oid)));
  }

  /** The cycle's position: perps from the account, spot from the bot's own fills (never the trader's other coins). */
  private async position(ctx: StrategyContext, c: MartingaleConfig, fills: Fill[]): Promise<{ pos: number; avg: number; balance: number; sold: number }> {
    const m = ctx.market.require(c.coin);
    const dir = this.dir(ctx, c);
    const acct = await ctx.ex.account();
    if (m.kind === "perp") {
      const p = acct.positions.find((x) => x.coin === c.coin);
      const size = p ? p.size : 0;
      const pos = (dir === "long" ? size > 0 : size < 0) ? Math.abs(size) : 0;
      return { pos, avg: p?.entryPx ?? 0, balance: pos, sold: 0 };
    }
    let bought = 0;
    let cost = 0;
    let sold = 0;
    for (const f of fills) {
      if (f.side === "buy") {
        bought += f.size;
        cost += f.size * f.price;
      } else sold += f.size;
    }
    const balance = acct.spot.find((b) => b.token === m.base)?.total ?? 0;
    return { pos: Math.max(0, bought - sold), avg: bought > 0 ? cost / bought : 0, balance, sold };
  }

  private async endCycle(ctx: StrategyContext, c: MartingaleConfig, result: CycleResult, openIds: Set<number>): Promise<void> {
    const s = this.st(ctx);
    const m = ctx.market.require(c.coin);
    const fills = await this.cycleFills(ctx, c);
    let profit = 0;
    if (m.kind === "perp") {
      for (const f of fills) profit += f.closedPnl - f.fee - f.builderFee;
    } else {
      for (const f of fills) profit += (f.side === "sell" ? 1 : -1) * f.size * f.price - f.fee - f.builderFee;
    }
    const leftover = s.rungs.filter((g) => g.status === "open" && g.oid != null && openIds.has(g.oid)).map((g) => ({ coin: c.coin, oid: g.oid! }));
    for (const o of [s.tp, s.sl]) if (o && openIds.has(o.oid)) leftover.push({ coin: c.coin, oid: o.oid });
    if (leftover.length) await ctx.ex.cancelOrders(leftover);
    for (const g of s.rungs) if (g.status === "open") g.status = "cancelled";

    const safetyFilled = s.rungs.filter((g) => g.status === "filled").length;
    s.cyclesDone++;
    s.profit += profit;
    s.history.unshift({ cycle: s.cycle, result, safetyFilled, profit, startedAt: s.cycleStart, endedAt: ctx.now() });
    if (s.history.length > 50) s.history.length = 50;
    s.nextFloor = fills.reduce((a, f) => Math.max(a, f.time + 1), s.fillFloor);
    s.tp = null;
    s.sl = null;
    s.pos = 0;
    s.hadPosition = false;

    const label = m.label;
    const how = result === "take-profit" ? "take profit filled" : result === "stop-loss" ? "stop-loss hit" : "position closed outside the bot";
    ctx.log(`Cycle ${s.cycle} complete (${how}) after ${safetyFilled} safety order${safetyFilled === 1 ? "" : "s"}: ${usd(profit)} after fees`, profit >= 0 ? "trade" : "warn");

    if (result === "stop-loss") {
      s.phase = "done";
      return ctx.requestStop(`Stop-loss hit in cycle ${s.cycle} on ${label} (${usd(profit)}). The bot stops after a stop-loss so you can decide what to do next.`);
    }
    if (result === "closed outside the bot") {
      s.phase = "done";
      return ctx.requestStop(`The ${label} position was closed outside the bot (by hand or by liquidation). The bot stopped.`);
    }
    if (!c.repeat) {
      s.phase = "done";
      return ctx.requestStop("Cycle complete. Repeat cycles is off, so the bot stopped.");
    }
    if (c.maxCycles > 0 && s.cyclesDone >= c.maxCycles) {
      s.phase = "done";
      return ctx.requestStop(`Finished ${s.cyclesDone} cycle${s.cyclesDone === 1 ? "" : "s"}, the most you set.`);
    }
    s.phase = "cooldown";
    s.cooldownUntil = ctx.now() + c.cooldownSec * 1000;
    if (c.cooldownSec > 0) ctx.log(`Next cycle in ${c.cooldownSec} s`);
  }

  status(ctx: StrategyContext, c: MartingaleConfig): StrategyStatus {
    const s = this.st(ctx);
    const m = ctx.market.get(c.coin);
    const label = m?.label ?? c.coin;
    const dir = m?.kind === "spot" ? "long" : c.direction;
    const plan = ladder(c);
    const total = maxCapital(c);
    const lastDev = plan.at(-1)?.deviation ?? 0;
    const started = s.cycle > 0;
    const filled = s.rungs.filter((g) => g.status === "filled");
    const next = s.phase === "active" ? s.rungs.find((g) => g.status === "open") : undefined;
    const inUse = s.phase === "active" ? s.baseSize * s.basePx + filled.reduce((a, g) => a + g.size * g.price, 0) : 0;
    const slPx = s.sl?.price ?? (started && c.stopLossPct > 0 ? stopLossPrice(s.rungs.at(-1)?.price ?? s.basePx, c.stopLossPct, dir) : 0);

    let headline: string;
    if (!started) headline = `${dir === "long" ? "Long" : "Short"} ${label}: ${usd(c.baseUsd, 0)} base order and ${c.safetyCount} safety orders, up to ${usd(total, 0)} in total. Starts when you press Start.`;
    else if (s.phase === "active") headline = `Cycle ${s.cycle} · ${dir} ${label} · ${filled.length} of ${s.rungs.length} safety orders filled`;
    else if (s.phase === "cooldown") headline = `Cycle ${s.cycle} done · ${dir} ${label} · next cycle in ${Math.max(0, Math.ceil((s.cooldownUntil - ctx.now()) / 1000))} s`;
    else headline = `Finished · ${dir} ${label} · ${s.cyclesDone} cycle${s.cyclesDone === 1 ? "" : "s"} completed`;

    const active = s.phase === "active";
    const rows: (string | number)[][] = [];
    if (active || (started && s.rungs.length)) {
      rows.push(["Base", fmtPrice(s.basePx), usd(s.baseSize * s.basePx), "Filled"]);
      for (const g of s.rungs) rows.push([`${g.step}`, `${fmtPrice(g.price)} (${signed(dir, g.deviation)})`, usd(g.size * g.price), statusLabel(g.status)]);
    } else {
      rows.push(["Base", "Market price at start", usd(c.baseUsd), "-"]);
      for (const p of plan) rows.push([`${p.step}`, `${signed(dir, p.deviation)} from the base`, usd(p.usd), "-"]);
    }

    return {
      headline,
      metrics: [
        { label: "Average entry", value: active && s.avg ? fmtPrice(s.avg) : "-" },
        { label: "Take-profit price", value: active && s.tp ? fmtPrice(s.tp.price) : "-", hint: `${c.takeProfitPct}% past the average` },
        { label: "Next safety order", value: next ? fmtPrice(next.price) : "-", hint: next ? `${usd(next.size * next.price)} at ${signed(dir, next.deviation)}` : active ? "All used" : undefined },
        { label: "Capital in use", value: `${usd(inUse, 0)} / ${usd(total, 0)}`, tone: inUse > total * 0.5 ? "warn" : "neutral", hint: m?.kind === "perp" ? `Order value; margin ≈ ÷ ${c.leverage}` : "Max capital if every order fills" },
        { label: "Last safety order at", value: signed(dir, lastDev), hint: "From the base price" },
        { label: "Stop-loss", value: c.stopLossPct > 0 ? (slPx ? fmtPrice(slPx) : `${signed(dir, stopLossDeviation(c, dir))}`) : "Off", tone: c.stopLossPct > 0 ? "neutral" : "warn" },
        { label: "Cycles completed", value: String(s.cyclesDone) },
        { label: "Profit from completed cycles", value: usd(s.profit), tone: s.profit > 0 ? "up" : s.profit < 0 ? "down" : "neutral", hint: "After trading fees" },
      ],
      tables: [
        { title: "Safety order ladder", columns: ["Step", "Price", "Size", "Status"], rows },
        {
          title: "Completed cycles",
          columns: ["Cycle", "Result", "Safety orders used", "Profit"],
          rows: s.history.slice(0, 10).map((h) => [h.cycle, resultLabel(h.result), `${h.safetyFilled} of ${c.safetyCount}`, usd(h.profit)]),
          empty: "Finished cycles show here.",
        },
      ],
      notes: [
        `If every safety order fills, the bot holds ${usd(total, 0)} of ${m?.base ?? c.coin}${m?.kind === "perp" ? ` (about ${usd(total / Math.max(1, c.leverage), 0)} margin at ${c.leverage}×)` : ""}, with the last order ${signed(dir, lastDev)} from the base price.`,
        "Each safety order is larger than the one before, so a trend against you puts most of the money in at the worst prices. The stop-loss is the only exit if the price keeps going.",
      ],
    };
  }
}

function statusLabel(s: RungStatus): string {
  return s === "open" ? "Waiting" : s === "filled" ? "Filled" : s === "rejected" ? "Rejected" : "Cancelled";
}

function resultLabel(r: CycleResult): string {
  return r === "take-profit" ? "Take profit" : r === "stop-loss" ? "Stop-loss" : "Closed outside the bot";
}
