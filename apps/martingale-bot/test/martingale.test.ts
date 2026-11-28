import { describe, expect, it } from "vitest";
import { BotEngine, PaperExchange, type RiskLimits } from "@hypr/core";
import { fakeMarket } from "../../../packages/core/test/fixtures.ts";
import { martingaleApp } from "../src/app.ts";
import { ladder, maxCapital, rungPrice, stopLossPrice, takeProfitPrice, validateMartingale, type MartingaleConfig } from "../src/strategy.ts";

const risk: RiskLimits = { maxLossUsd: 0, maxOrderUsd: 0, maxPositionUsd: 0, closeOnStop: false };

const btc: MartingaleConfig = {
  coin: "BTC",
  direction: "long",
  baseUsd: 100,
  safetyUsd: 100,
  safetyCount: 3,
  stepPct: 1,
  stepScale: 1,
  sizeMultiplier: 2,
  takeProfitPct: 1,
  stopLossPct: 0,
  leverage: 3,
  repeat: true,
  cooldownSec: 60,
  maxCycles: 0,
};

/** A clock shared by the engine and practice exchange, starting one minute into an hour. */
function clock() {
  const c = { t: 3_600_000 * 500_000 + 60_000, now: () => c.t };
  return c;
}

async function setup(mids?: Record<string, number>) {
  const { info, market } = await fakeMarket(mids);
  const time = clock();
  const paper = new PaperExchange(market, 10_000, undefined, time.now);
  const engine = new BotEngine({ app: martingaleApp, exchange: paper, market, now: time.now });
  return { info, market, paper, engine, time };
}

const st = (engine: BotEngine<MartingaleConfig>) => engine.snapshot()!.strategyState.__s as { profit: number; cyclesDone: number; cycle: number; phase: string };
const metric = (engine: BotEngine<MartingaleConfig>, label: string) => engine.status().strategy.metrics?.find((m) => m.label === label)?.value;

describe("ladder maths", () => {
  it("spaces safety orders by step × scale and sizes them by the multiplier", () => {
    const l = ladder({ safetyCount: 3, stepPct: 1, stepScale: 1.5, safetyUsd: 10, sizeMultiplier: 2 });
    expect(l.map((r) => r.deviation)).toEqual([expect.closeTo(0.01, 10), expect.closeTo(0.025, 10), expect.closeTo(0.0475, 10)]);
    expect(l.map((r) => r.usd)).toEqual([10, 20, 40]);
    expect(maxCapital({ baseUsd: 10, safetyCount: 3, stepPct: 1, stepScale: 1.5, safetyUsd: 10, sizeMultiplier: 2 })).toBe(80);
    expect(ladder({ safetyCount: 4, stepPct: 2, stepScale: 1, safetyUsd: 20, sizeMultiplier: 1 }).map((r) => +r.deviation.toFixed(4))).toEqual([0.02, 0.04, 0.06, 0.08]);
  });

  it("mirrors prices for shorts", () => {
    expect(rungPrice(100, 0.025, "long")).toBeCloseTo(97.5, 10);
    expect(rungPrice(100, 0.025, "short")).toBeCloseTo(102.5, 10);
    expect(takeProfitPrice(100, 1, "long")).toBeCloseTo(101, 10);
    expect(takeProfitPrice(100, 1, "short")).toBeCloseTo(99, 10);
    expect(stopLossPrice(95, 5, "long")).toBeCloseTo(90.25, 10);
    expect(stopLossPrice(105, 5, "short")).toBeCloseTo(110.25, 10);
  });

  it("refuses orders under $10, too many steps, big multipliers and ladders past liquidation", async () => {
    const { market } = await fakeMarket();
    expect(await validateMartingale(martingaleApp.defaults, market)).toEqual([]);
    expect(await validateMartingale(btc, market)).toEqual([]);
    expect((await validateMartingale({ ...btc, baseUsd: 5 }, market)).join()).toMatch(/minimum/);
    expect((await validateMartingale({ ...btc, safetyUsd: 9 }, market)).join()).toMatch(/minimum/);
    expect((await validateMartingale({ ...btc, safetyCount: 16 }, market)).join()).toMatch(/between 1 and 15/);
    expect((await validateMartingale({ ...btc, sizeMultiplier: 3.5 }, market)).join()).toMatch(/multiplier/);
    expect((await validateMartingale({ ...btc, safetyCount: 10, stepPct: 1.5, leverage: 20 }, market)).join()).toMatch(/liquidated/);
    expect((await validateMartingale({ ...btc, coin: "@107", safetyCount: 15, stepPct: 10, leverage: 1 }, market)).join()).toMatch(/close to zero/);
  });
});

describe("martingale cycles on practice money", () => {
  it("runs a full long cycle on BTC perp and starts the next after the pause", async () => {
    const { info, paper, engine, time } = await setup();
    await engine.start(btc, risk);
    let orders = await paper.openOrders();
    // Base bought at 100,030 (mid + practice slippage); safety orders 1%, 2%, 3% below it.
    expect(orders.filter((o) => o.side === "buy").map((o) => o.price)).toEqual([99_030, 98_029, 97_029]);
    expect(orders.filter((o) => o.side === "buy").map((o) => o.size)).toEqual([0.001, 0.00204, 0.00412]);
    const tp1 = orders.find((o) => o.side === "sell")!;
    expect(tp1).toMatchObject({ price: 101_030, size: 0.001, reduceOnly: true });

    info.mids.BTC = 98_000; // fills safety orders 1 and 2
    time.t += 4000;
    await engine.tick();
    let acct = await paper.account();
    const pos = acct.positions.find((p) => p.coin === "BTC")!;
    expect(pos.size).toBeCloseTo(0.00404, 8);
    orders = await paper.openOrders();
    const tp2 = orders.find((o) => o.side === "sell")!;
    expect(tp2.size).toBeCloseTo(0.00404, 8);
    expect(tp2.price).toBeCloseTo(pos.entryPx * 1.01, -1);
    expect(tp2.price).toBeLessThan(tp1.price);
    expect(orders.filter((o) => o.side === "buy")).toHaveLength(1);
    expect(engine.status().strategy.headline).toBe("Cycle 1 · long BTC-PERP · 2 of 3 safety orders filled");

    info.mids.BTC = 100_000; // recovers past the new take profit
    time.t += 4000;
    await engine.tick();
    acct = await paper.account();
    expect(acct.positions.find((p) => p.coin === "BTC")).toBeUndefined();
    expect(await paper.openOrders()).toHaveLength(0); // safety order 3 cancelled
    expect(st(engine).cyclesDone).toBe(1);
    expect(st(engine).profit).toBeGreaterThan(0);
    expect(metric(engine, "Cycles completed")).toBe("1");
    expect(engine.status().strategy.headline).toMatch(/next cycle in 60 s/);

    time.t += 30_000;
    await engine.tick();
    expect(await paper.openOrders()).toHaveLength(0);

    time.t += 31_000;
    await engine.tick();
    orders = await paper.openOrders();
    expect(orders.filter((o) => o.side === "buy")).toHaveLength(3);
    expect(orders.filter((o) => o.side === "sell")).toHaveLength(1);
    expect(st(engine).cycle).toBe(2);
    expect(st(engine).cyclesDone).toBe(1); // the new cycle's fills do not change the old profit
    expect(engine.status().strategy.headline).toMatch(/^Cycle 2 · long BTC-PERP · 0 of 3/);
    await engine.stop();
  });

  it("mirrors everything for a short on ETH perp and stops when repeat is off", async () => {
    const { info, paper, engine, time } = await setup();
    await engine.start({ ...btc, coin: "ETH", direction: "short", safetyCount: 2, stepPct: 2, takeProfitPct: 1.5, leverage: 2, repeat: false }, risk);
    let orders = await paper.openOrders();
    // Base sold at 3,998.8; safety sells 2% and 4% above it, take profit is a reduce-only buy below.
    expect(orders.filter((o) => o.side === "sell").map((o) => o.price)).toEqual([4078.8, 4158.8]);
    expect(orders.find((o) => o.side === "buy")).toMatchObject({ price: 3938.8, size: 0.025, reduceOnly: true });

    info.mids.ETH = 4100;
    time.t += 4000;
    await engine.tick();
    const pos = (await paper.account()).positions.find((p) => p.coin === "ETH")!;
    expect(pos.size).toBeCloseTo(-0.0495, 8);
    orders = await paper.openOrders();
    const tp = orders.find((o) => o.side === "buy")!;
    expect(tp.size).toBeCloseTo(0.0495, 8);
    expect(tp.price).toBeCloseTo(pos.entryPx * 0.985, 0);

    info.mids.ETH = 3900;
    time.t += 4000;
    await engine.tick();
    expect(engine.running).toBe(false);
    expect(engine.status().stopReason).toMatch(/Repeat cycles is off/);
    expect(st(engine).profit).toBeGreaterThan(0);
    expect((await paper.account()).positions).toHaveLength(0);
  });

  it("closes on the stop-loss and stops the bot", async () => {
    const { info, paper, engine, time } = await setup();
    await engine.start({ ...btc, safetyCount: 2, stopLossPct: 2 }, risk);
    const sl = (await paper.openOrders()).find((o) => o.trigger);
    expect(sl).toMatchObject({ side: "sell", reduceOnly: true, trigger: { px: 96_068, tpsl: "sl" } });

    info.mids.BTC = 98_000; // both safety orders fill, the stop-loss grows with the position
    time.t += 4000;
    await engine.tick();
    expect((await paper.openOrders()).find((o) => o.trigger)!.size).toBeCloseTo(0.00404, 8);

    info.mids.BTC = 95_000;
    time.t += 4000;
    await engine.tick();
    expect(engine.running).toBe(false);
    expect(engine.status().stopReason).toMatch(/Stop-loss hit in cycle 1/);
    expect(st(engine).profit).toBeLessThan(0);
    expect((await paper.account()).positions).toHaveLength(0);
    expect(await paper.openOrders()).toHaveLength(0);
  });

  it("closes the rest at market when the price gaps through the ladder and the stop-loss at once", async () => {
    const { info, paper, engine, time } = await setup();
    await engine.start({ ...btc, safetyCount: 2, stopLossPct: 2 }, risk);
    info.mids.BTC = 95_000; // safety orders and the (base-sized) stop-loss all fire in one move
    time.t += 4000;
    await engine.tick();
    expect(engine.running).toBe(false);
    expect(engine.status().stopReason).toMatch(/Stop-loss/);
    expect(engine.recentLogs().some((l) => /close the rest/.test(l.message))).toBe(true);
    expect((await paper.account()).positions).toHaveLength(0);
  });

  it("on spot, buys long only and sells just what it bought", async () => {
    const { info, paper, engine, time } = await setup();
    // The trader already holds 10 HYPE of their own.
    await paper.placeOrders([{ coin: "@107", side: "buy", size: 10, type: "market" }]);
    await engine.start({ ...btc, coin: "@107", direction: "short", baseUsd: 50, safetyUsd: 50, safetyCount: 2, stepPct: 2, sizeMultiplier: 1.5, takeProfitPct: 2, leverage: 1, repeat: false }, risk);
    let orders = await paper.openOrders();
    expect(orders.filter((o) => o.side === "buy").map((o) => o.price)).toEqual([39.212, 38.412]);
    expect(orders.find((o) => o.side === "sell")).toMatchObject({ size: 1.25, price: 40.812, reduceOnly: false });

    info.mids["@107"] = 39;
    time.t += 4000;
    await engine.tick();
    orders = await paper.openOrders();
    expect(orders.find((o) => o.side === "sell")!.size).toBeCloseTo(1.25 + 1.27, 8);

    info.mids["@107"] = 41;
    time.t += 4000;
    await engine.tick();
    expect(engine.running).toBe(false);
    expect(st(engine).profit).toBeGreaterThan(0);
    const hype = (await paper.account()).spot.find((b) => b.token === "HYPE")!.total;
    expect(hype).toBeCloseTo(10, 8);
  });

  it("refuses to start on a perp market where the trader already has a position", async () => {
    const { paper, engine } = await setup();
    await paper.placeOrders([{ coin: "BTC", side: "buy", size: 0.001, type: "market" }]);
    await expect(engine.start(btc, risk)).rejects.toThrow(/already hold a BTC-PERP position/);
  });
});
