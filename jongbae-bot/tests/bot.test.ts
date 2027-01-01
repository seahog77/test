import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { HostKvApi } from "@grok/agent-sdk/kv";
import { PaperBroker, TossBroker, TossError } from "../bot/lib/broker.js";
import { kstMs, loadMode, loadPlan, type Mode, roundDown, roundUp, tickSize } from "../bot/lib/config.js";
import { alert, BASELINE_IPS, checkEgressIps } from "../bot/lib/runtime.js";
import { loadState, PAUSE_KEY, remaining, tick } from "../bot/lib/strategy.js";

const plan = loadPlan({});
const D1 = "2026-12-29";
const D2 = "2026-12-30";

function memoryKv(): HostKvApi {
  const m = new Map<string, string>();
  return {
    get: async (k) => (m.has(k) ? JSON.parse(m.get(k)!) : undefined),
    put: async (k, v) => void m.set(k, JSON.stringify(v)),
    delete: async (k) => void m.delete(k),
  };
}

function day(date: string) {
  const t = (h: string) => `${date}T${h}:00+09:00`;
  return {
    date,
    integrated: {
      regularMarket: { startTime: t("09:00"), endTime: t("15:30") },
      afterMarket: { startTime: t("15:30"), singlePriceAuctionEndTime: t("15:40"), endTime: t("20:00") },
    },
  };
}

function statusOf(o: any): string {
  return o.status ?? (o.filled === o.qty ? "FILLED" : o.filled ? "PARTIAL_FILLED" : o.open ? "PENDING" : "CANCELED");
}

/** In-memory stand-in for the Toss Open API, shaped like the official spec. */
class FakeToss {
  now = kstMs(D1, "15:40");
  price = 470_000;
  quoteAt: number | undefined;
  noQuoteTime = false;
  refuseSells = 0;
  onCall: ((path: string) => Promise<void>) | undefined;
  cash = 10_000_000;
  preexisting = 10; // Shares the user held before the bot.
  buyFill: number | "all" = "all";
  blocked = false;
  dropNextOrderResponse = false;
  loseNextOrderRequest = false;
  dropNextOcoResponse = false;
  orders = new Map<string, any>();
  ocos = new Map<string, any>();
  keys = new Map<string, string>();
  calls: string[] = [];
  seq = 0;
  tokens = 0;

  held() {
    let n = this.preexisting;
    for (const o of this.orders.values()) n += o.side === "BUY" ? o.filled : -o.filled;
    return n;
  }

  fetch = (async (url: string, init: RequestInit) => {
    const u = new URL(url);
    assert.equal(u.origin, "https://openapi.tossinvest.com");
    const method = init.method!;
    const path = u.pathname;
    await this.onCall?.(path);
    const headers = init.headers as Record<string, string>;
    this.calls.push(`${method} ${path}`);
    const ok = (result: unknown) => Response.json({ result });
    const err = (status: number, code: string) => Response.json({ error: { requestId: "r", code, message: code } }, { status });

    if (path === "/oauth2/token") {
      if (this.blocked) return Response.json({ error: "access_denied" }, { status: 403 });
      return Response.json({ access_token: `tok${++this.tokens}`, expires_in: 86400 });
    }
    if (this.blocked) return err(403, "ip-not-allowed");
    if (headers.authorization !== `Bearer tok${this.tokens}`) return err(401, "token-revoked");
    const body = typeof init.body === "string" && init.body ? JSON.parse(init.body) : undefined;
    const iso = (ms: number) => new Date(ms).toISOString();

    if (path === "/api/v1/prices") return ok([{ symbol: "006400", lastPrice: String(this.price), timestamp: this.noQuoteTime ? null : iso(this.quoteAt ?? this.now) }]);
    if (path === "/api/v1/trades") return ok([{ price: String(this.price), volume: "1", timestamp: iso(this.now), currency: "KRW" }]);
    if (path === "/api/v1/orderbook") return ok({ asks: [{ price: String(this.price + 500), volume: "10" }, { price: String(this.price), volume: "3" }], bids: [] });
    if (path === "/api/v1/market-calendar/KR") {
      const d = u.searchParams.get("date")!;
      return ok({ today: day(d), previousBusinessDay: day("2026-12-28"), nextBusinessDay: day(d === D1 ? D2 : "2027-01-04") });
    }
    if (path === "/api/v1/accounts") return ok([{ accountNo: "1", accountSeq: 7, accountType: "BROKERAGE" }]);
    assert.equal(headers["X-Tossinvest-Account"], "7");

    if (path === "/api/v1/buying-power") return ok({ currency: "KRW", cashBuyingPower: String(this.cash) });
    if (path === "/api/v1/sellable-quantity") return ok({ sellableQuantity: String(this.held()) });

    if (path === "/api/v1/orders" && method === "GET") {
      const open = u.searchParams.get("status") === "OPEN";
      const orders = [...this.orders.values()].filter((o) => o.open === open).map((o) => ({
        ...o.body,
        orderId: o.id,
        status: statusOf(o),
        execution: { filledQuantity: String(o.filled) },
        orderedAt: iso(o.orderedAt ?? this.now),
      }));
      return ok({ orders, hasNext: false, nextCursor: null });
    }
    if (path === "/api/v1/orders" && method === "POST") {
      assert.match(body.clientOrderId, /^[a-zA-Z0-9\-_]{1,36}$/);
      const known = this.keys.get(body.clientOrderId);
      if (known) return ok({ orderId: known, clientOrderId: body.clientOrderId });
      if (this.loseNextOrderRequest) {
        this.loseNextOrderRequest = false;
        throw new TypeError("socket hang up");
      }
      if (body.side === "SELL" && this.refuseSells > 0) {
        this.refuseSells--;
        return err(422, "order-refused");
      }
      const qty = Number(body.quantity);
      if (body.orderType === "LIMIT") assert.equal(Number(body.price) % tickSize(Number(body.price)), 0);
      else assert.equal(body.price, undefined);
      if (body.side === "SELL") {
        assert.ok(![...this.ocos.values()].some((k) => k.status === "WATCHING"), "OCO must be cancelled before the bot sells");
      }
      const filled = body.side === "BUY" && this.buyFill !== "all" ? this.buyFill : qty;
      const id = `o${++this.seq}`;
      this.orders.set(id, { id, side: body.side, qty, filled, avg: this.price, open: filled < qty, body, orderedAt: this.now });
      this.keys.set(body.clientOrderId, id);
      if (this.dropNow()) throw new TypeError("socket hang up");
      return ok({ orderId: id, clientOrderId: body.clientOrderId });
    }
    const om = path.match(/^\/api\/v1\/orders\/([^/]+)(\/cancel)?$/);
    if (om) {
      const o = this.orders.get(om[1])!;
      if (om[2]) {
        o.open = false;
        o.canceled = true;
        return ok({ orderId: `c${o.id}` });
      }
      return ok({ orderId: o.id, symbol: "006400", status: statusOf(o), execution: { filledQuantity: String(o.filled), averageFilledPrice: o.filled ? String(o.avg) : null } });
    }

    if (path === "/api/v1/conditional-orders" && method === "POST") {
      assert.equal(body.type, "OCO");
      assert.ok(Number(body.first.triggerPrice) > this.price && this.price > Number(body.second.triggerPrice));
      for (const leg of [body.first, body.second]) assert.equal(Number(leg.orderPrice) % 500, 0);
      const known = this.keys.get(body.clientOrderId);
      if (known) return ok({ conditionalOrderId: known });
      const id = `k${++this.seq}`;
      this.ocos.set(id, { id, body, status: "WATCHING", triggered: null });
      this.keys.set(body.clientOrderId, id);
      if (this.dropNextOcoResponse) {
        this.dropNextOcoResponse = false;
        throw new TypeError("socket hang up");
      }
      return ok({ conditionalOrderId: id });
    }
    const cm = path.match(/^\/api\/v1\/conditional-orders\/([^/]+)$/);
    if (cm) {
      const k = this.ocos.get(cm[1]);
      if (!k) return err(404, "not-found");
      if (method === "DELETE") {
        this.ocos.delete(cm[1]);
        return new Response(null, { status: 204 });
      }
      return ok({ status: k.status, first: { triggeredOrderId: k.triggered }, second: { triggeredOrderId: null } });
    }
    throw new Error(`unexpected ${method} ${path}`);
  }) as typeof fetch;

  private dropNow() {
    const d = this.dropNextOrderResponse;
    this.dropNextOrderResponse = false;
    return d;
  }

  list(side: string) {
    return [...this.orders.values()].filter((o) => o.side === side);
  }
}

function harness(mode: Mode = "live") {
  const kv = memoryKv();
  const toss = new FakeToss();
  const log: string[] = [];
  const notify = async (t: string) => void log.push(t);
  let current = mode;
  const broker = () => new TossBroker({ clientId: "id", clientSecret: "s", kv, fetch: toss.fetch, now: () => toss.now, sleep: async () => {} });
  return {
    kv,
    toss,
    log,
    notify,
    setMode: (m: Mode) => (current = m),
    state: () => loadState(kv, plan, current),
    /** One schedule fire: a fresh broker each time, like hosted runs. */
    async at(date: string, hhmm: string, price?: number) {
      toss.now = kstMs(date, hhmm);
      if (price !== undefined) toss.price = price;
      const live = broker();
      const paper = new PaperBroker(live, kv);
      await tick({ kv, plan, mode: current, brokerFor: (m) => (m === "live" ? live : paper), notify, now: () => toss.now });
      return loadState(kv, plan, current);
    },
  };
}

test("defaults to paper and caps the budget", () => {
  assert.equal(loadMode({}), "paper");
  assert.equal(loadMode({ JONGBAE_LIVE: "false" }), "paper");
  assert.equal(loadMode({ JONGBAE_LIVE: "true" }), "live");
  assert.throws(() => loadPlan({ JONGBAE_PLAN: JSON.stringify({ ...plan, budget: 3_000_001 }) }));
  assert.equal(roundUp(499_600), 500_000);
  assert.equal(roundDown(200_050), 200_000);
});

test("gap-up: buy at 19:50, sell half at open, rest at +3%", async () => {
  const h = harness();
  assert.equal((await h.at(D1, "10:00")).phase, "watching");
  assert.equal(h.toss.calls.length, 0, "no API calls before the after-market");
  await h.at(D1, "15:40");
  await h.at(D1, "19:49");
  assert.equal(h.toss.orders.size, 0);

  const s = await h.at(D1, "19:50");
  assert.equal(s.phase, "holding");
  const [buy] = h.toss.list("BUY");
  assert.equal(buy.qty, 6);
  assert.equal(buy.body.price, "470500");
  assert.ok(buy.qty * Number(buy.body.price) <= 3_000_000);
  assert.equal(h.toss.ocos.size, 1);
  await h.at(D1, "19:51");
  assert.equal(h.toss.list("BUY").length, 1);

  h.toss.quoteAt = kstMs(D2, "08:49");
  await h.at(D2, "09:00", 475_000);
  assert.equal(h.toss.list("SELL").length, 0, "waits for the opening print");
  h.toss.quoteAt = undefined;
  const half = await h.at(D2, "09:01");
  assert.equal(remaining(half), 3);
  assert.equal([...h.toss.ocos.values()][0].body.quantity, "3");

  await h.at(D2, "09:30", 480_000);
  assert.equal(h.toss.list("SELL").length, 1);
  await h.at(D2, "10:00", 484_500);
  const done = await h.at(D2, "10:01");
  assert.equal(done.phase, "done");
  assert.equal(h.toss.held(), h.toss.preexisting, "only the bot's shares are sold");
  assert.equal(h.toss.ocos.size, 0);
  assert.equal(h.toss.tokens, 1, "token is reused across ticks");
  console.log(h.log.join("\n"));
});

test("below the entry line: no buy", async () => {
  const h = harness();
  const s = await h.at(D1, "19:50", 453_500);
  assert.equal(s.phase, "done");
  await h.at(D1, "19:51", 470_000);
  assert.equal(h.toss.orders.size, 0);
});

test("opening below -2% stops out the whole position", async () => {
  const h = harness();
  await h.at(D1, "19:50");
  await h.at(D2, "09:00", 455_000);
  assert.deepEqual(h.toss.list("SELL").map((o) => o.qty), [6]);
  assert.equal((await h.at(D2, "09:01")).phase, "done");
});

test("small gap down is held, then closed at 11:30", async () => {
  const h = harness();
  await h.at(D1, "19:50");
  await h.at(D2, "09:00", 468_000);
  await h.at(D2, "11:29", 471_000);
  assert.equal(h.toss.list("SELL").length, 0);
  await h.at(D2, "11:30");
  assert.equal(h.toss.list("SELL")[0].qty, 6);
});

test("partial buy is cancelled at 19:58 and only the filled shares are sold", async () => {
  const h = harness();
  h.toss.buyFill = 4;
  assert.equal((await h.at(D1, "19:50")).phase, "buying");
  assert.equal((await h.at(D1, "19:57")).phase, "buying");
  const s = await h.at(D1, "19:58");
  assert.equal(remaining(s), 4);
  await h.at(D2, "09:00", 459_000);
  assert.equal(h.toss.list("SELL")[0].qty, 4);
});

test("a lost order response is recovered without a second buy", async () => {
  const h = harness();
  h.toss.dropNextOrderResponse = true;
  await assert.rejects(h.at(D1, "19:50"), TossError);
  assert.equal((await h.at(D1, "19:51")).phase, "holding");
  assert.equal(h.toss.list("BUY").length, 1);
});

test("an unknown order past the resend window halts", async () => {
  const h = harness();
  h.toss.dropNextOrderResponse = true;
  await assert.rejects(h.at(D1, "19:50"));
  assert.equal((await h.at(D1, "20:00")).phase, "halted");
  assert.equal(h.toss.list("BUY").length, 1);
});

test("an OCO that fired is followed instead of selling again", async () => {
  const h = harness();
  const s = await h.at(D1, "19:50");
  const oco = h.toss.ocos.get(s.oco!.id!);
  h.toss.orders.set("fired", { id: "fired", side: "SELL", qty: 6, filled: 6, avg: 484_500, open: false });
  Object.assign(oco, { status: "COMPLETED", triggered: "fired" });
  const done = await h.at(D2, "09:00", 485_000);
  assert.equal(done.phase, "done");
  assert.equal(h.toss.list("SELL").length, 1);
});

test("an unfilled OCO limit is replaced by a market sale", async () => {
  const h = harness();
  const s = await h.at(D1, "19:50");
  const oco = h.toss.ocos.get(s.oco!.id!);
  h.toss.orders.set("fired", { id: "fired", side: "SELL", qty: 6, filled: 2, avg: 460_500, open: true });
  Object.assign(oco, { status: "ORDERED", triggered: "fired" });
  await h.at(D2, "09:00", 450_000);
  assert.equal(h.toss.list("SELL").length, 1);
  await h.at(D2, "09:01");
  assert.deepEqual(h.toss.list("SELL").map((o) => o.qty), [6, 4]);
});

test("403 at entry alerts and retries on a later tick", async () => {
  const h = harness();
  await h.at(D1, "19:49");
  h.toss.blocked = true;
  const err = await h.at(D1, "19:50").catch((e) => e);
  await alert(h.kv, err, h.notify, h.toss.now);
  await alert(h.kv, err, h.notify, h.toss.now + 60_000);
  assert.equal(h.log.filter((l) => l.includes("403")).length, 1);
  h.toss.blocked = false;
  assert.equal((await h.at(D1, "19:52")).phase, "holding");
});

test("paper mode never sends an order", async () => {
  const h = harness("paper");
  assert.equal((await h.at(D1, "19:50")).phase, "holding");
  await h.at(D2, "09:00", 475_000);
  await h.at(D2, "11:30", 476_000);
  assert.equal((await h.at(D2, "11:31")).phase, "done");
  assert.ok(!h.toss.calls.some((c) => /orders|buying-power|sellable|accounts/.test(c)));
});

test("pause stops trading, and a live position is still sold after live is turned off", async () => {
  const h = harness();
  await h.at(D1, "19:50");
  h.setMode("paper");
  await h.kv.put(PAUSE_KEY, { at: 0, reason: "" });
  await h.at(D2, "09:00", 450_000);
  assert.equal(h.toss.list("SELL").length, 0);
  await h.kv.delete(PAUSE_KEY);
  await h.at(D2, "09:01");
  assert.equal(h.toss.list("SELL")[0].qty, 6);
});

test("cash limits the quantity", async () => {
  const h = harness();
  h.toss.cash = 1_000_000;
  await h.at(D1, "19:50");
  assert.equal(h.toss.list("BUY")[0].qty, 2);
});

test("egress IP check reports new addresses once", async () => {
  const file = readFileSync(new URL("../allowed-ips.txt", import.meta.url), "utf8").trim().split("\n");
  assert.deepEqual([...BASELINE_IPS], file);
  const kv = memoryKv();
  const log: string[] = [];
  const feed = (ips: string[]) => (async () => Response.json({ version: 1, agentSdk: { a: ips.map((i) => `${i}/32`) } })) as unknown as typeof fetch;
  const notify = async (t: string) => void log.push(t);
  await checkEgressIps(kv, BASELINE_IPS, notify, feed(file));
  assert.equal(log.length, 0);
  await checkEgressIps(kv, BASELINE_IPS, notify, feed([...file, "1.2.3.4"]));
  await checkEgressIps(kv, BASELINE_IPS, notify, feed([...file, "1.2.3.4"]));
  assert.equal(log.length, 1);
  assert.match(log[0], /1\.2\.3\.4/);
});

test("pausing during a buy cancels the rest and protects the fill", async () => {
  const h = harness();
  h.toss.buyFill = 4;
  await h.at(D1, "19:50");
  await h.kv.put(PAUSE_KEY, { at: 0, reason: "" });
  const s = await h.at(D1, "19:51");
  assert.equal(s.phase, "holding");
  assert.equal(remaining(s), 4);
  assert.equal(h.toss.list("BUY")[0].open, false);
  assert.equal([...h.toss.ocos.values()][0].body.quantity, "4");
  await h.at(D2, "11:30", 450_000);
  assert.equal(h.toss.list("SELL").length, 0);
});

test("a pause that lands mid-tick stops the buy before it is sent", async () => {
  const h = harness();
  h.toss.onCall = async (path) => {
    if (path === "/api/v1/buying-power") await h.kv.put(PAUSE_KEY, { at: 0, reason: "" });
  };
  assert.equal((await h.at(D1, "19:50")).phase, "watching");
  assert.equal(h.toss.orders.size, 0);
});

test("a slow tick keeps its lease, and a tick that lost it sends nothing", async () => {
  const h = harness();
  h.toss.onCall = async (path) => {
    h.toss.now += 100_000;
    if (path === "/api/v1/buying-power") {
      const lease = (await h.kv.get("jongbae:lease")) as { until: number };
      assert.ok(lease.until > h.toss.now, "lease was renewed");
      await h.kv.put("jongbae:lease", { owner: "other", until: h.toss.now + 60_000 });
    }
  };
  await h.at(D1, "19:50");
  assert.equal(h.toss.orders.size, 0);
  assert.equal((await h.state()).phase, "watching");
});

test("entry works when the quote has no timestamp", async () => {
  const h = harness();
  h.toss.noQuoteTime = true;
  assert.equal((await h.at(D1, "19:50")).phase, "holding");
});

test("a filled sell clears earlier sell failures", async () => {
  const h = harness();
  await h.at(D1, "19:50");
  h.toss.refuseSells = 2;
  await h.at(D2, "09:00", 475_000);
  assert.equal((await h.at(D2, "09:01")).sellFailures, 2);
  const s = await h.at(D2, "09:02");
  assert.equal(remaining(s), 3);
  assert.equal(s.sellFailures, 0);
});

test("a lost buy response is found while paused and then cancelled", async () => {
  const h = harness();
  h.toss.buyFill = 2;
  h.toss.dropNextOrderResponse = true;
  await assert.rejects(h.at(D1, "19:50"));
  await h.kv.put(PAUSE_KEY, { at: 0, reason: "" });
  const posts = () => h.toss.calls.filter((c) => c === "POST /api/v1/orders").length;
  const s = await h.at(D1, "19:51");
  assert.equal(posts(), 1, "no resend while paused");
  assert.equal(s.phase, "holding");
  assert.equal(h.toss.list("BUY")[0].open, false);
  assert.equal([...h.toss.ocos.values()][0].body.quantity, "2");
});

test("an order that never arrived is not created while paused", async () => {
  const h = harness();
  h.toss.loseNextOrderRequest = true;
  await assert.rejects(h.at(D1, "19:50"));
  await h.kv.put(PAUSE_KEY, { at: 0, reason: "" });
  assert.equal((await h.at(D1, "19:51")).phase, "buying");
  assert.equal((await h.at(D1, "19:59")).phase, "halted");
  assert.equal(h.toss.orders.size, 0);
});

test("a lost OCO response is recovered while paused", async () => {
  const h = harness();
  h.toss.dropNextOcoResponse = true;
  await assert.rejects(h.at(D1, "19:50"));
  await h.kv.put(PAUSE_KEY, { at: 0, reason: "" });
  const s = await h.at(D1, "19:51");
  assert.equal(s.phase, "holding");
  assert.ok(s.oco?.id);
  assert.equal(h.toss.ocos.size, 1);
});

test("a pause just before a sell is honored and restores the OCO", async () => {
  const h = harness();
  await h.at(D1, "19:50");
  h.toss.onCall = async (path) => {
    if (path === "/api/v1/sellable-quantity") await h.kv.put(PAUSE_KEY, { at: 0, reason: "" });
  };
  const s = await h.at(D2, "09:00", 475_000);
  assert.equal(h.toss.list("SELL").length, 0);
  assert.equal(s.openingChecked, false);
  assert.equal([...h.toss.ocos.values()][0].body.quantity, "6");
  h.toss.onCall = undefined;
  await h.kv.delete(PAUSE_KEY);
  assert.equal(remaining(await h.at(D2, "09:01")), 3);
});

test("a pause mid-tick leaves a working exit order alone", async () => {
  const h = harness();
  const s = await h.at(D1, "19:50");
  const oco = h.toss.ocos.get(s.oco!.id!);
  h.toss.orders.set("fired", { id: "fired", side: "SELL", qty: 6, filled: 2, avg: 460_500, open: true });
  Object.assign(oco, { status: "ORDERED", triggered: "fired" });
  await h.at(D2, "09:00", 450_000);
  h.toss.onCall = async (path) => {
    if (path === "/api/v1/prices") await h.kv.put(PAUSE_KEY, { at: 0, reason: "" });
  };
  await h.at(D2, "09:01");
  assert.equal(h.toss.orders.get("fired").open, true);
  assert.equal(h.toss.list("SELL").length, 1);
});

test("pausing after an OCO fired protects the shares left over", async () => {
  const h = harness();
  const s = await h.at(D1, "19:50");
  const oco = h.toss.ocos.get(s.oco!.id!);
  h.toss.orders.set("fired", { id: "fired", side: "SELL", qty: 6, filled: 2, avg: 460_500, open: false });
  Object.assign(oco, { status: "COMPLETED", triggered: "fired" });
  h.toss.onCall = async (path) => {
    if (path === "/api/v1/orders/fired") await h.kv.put(PAUSE_KEY, { at: 0, reason: "" });
  };
  await h.at(D2, "09:00", 455_000);
  h.toss.onCall = undefined;
  assert.equal((await h.state()).oco, null, "no OCO while the price is below the stop");
  const paused = await h.at(D2, "09:05", 470_000);
  assert.ok(paused.oco?.id);
  assert.equal(h.toss.ocos.get(paused.oco.id).body.quantity, "4");
  assert.equal(h.toss.list("SELL").length, 1);

  await h.kv.delete(PAUSE_KEY);
  await h.at(D2, "09:06");
  assert.equal(h.toss.ocos.has(paused.oco.id), false);
  assert.deepEqual(h.toss.list("SELL").map((o) => o.qty), [6, 4]);
});

test("paused recovery skips unfilled rejected orders", async () => {
  const h = harness();
  await h.at(D1, "19:50");
  h.toss.refuseSells = 1;
  await h.at(D2, "09:00", 475_000);
  const body = { symbol: "006400", side: "SELL", orderType: "MARKET", timeInForce: "DAY", quantity: "3" };
  h.toss.orders.set("rejected", { id: "rejected", side: "SELL", qty: 3, filled: 0, avg: 0, open: false, status: "REJECTED", body, orderedAt: h.toss.now });
  h.toss.orders.set("aux", { id: "aux", side: "SELL", qty: 3, filled: 0, avg: 0, open: false, status: "CANCEL_REJECTED", body, orderedAt: h.toss.now });
  h.toss.dropNextOrderResponse = true;
  await assert.rejects(h.at(D2, "09:01"), TossError);
  await h.kv.put(PAUSE_KEY, { at: 0, reason: "" });
  const s = await h.at(D2, "09:02");
  const gap = s.orders.filter((o) => o.reason === "gap").at(-1)!;
  assert.equal(s.phase, "holding");
  assert.match(gap.orderId!, /^o\d+$/);
  assert.equal(remaining(s), 3);
  assert.equal(h.toss.ocos.get(s.oco!.id!).body.quantity, "3");
});

test("a lone rejected match is not taken as the unknown order", async () => {
  const h = harness();
  await h.at(D1, "19:50");
  h.toss.loseNextOrderRequest = true;
  await assert.rejects(h.at(D2, "09:00", 475_000), TossError);
  const body = { symbol: "006400", side: "SELL", orderType: "MARKET", timeInForce: "DAY", quantity: "3" };
  h.toss.orders.set("rejected", { id: "rejected", side: "SELL", qty: 3, filled: 0, avg: 0, open: false, status: "REJECTED", body, orderedAt: h.toss.now });
  await h.kv.put(PAUSE_KEY, { at: 0, reason: "" });
  const s = await h.at(D2, "09:01");
  assert.equal(s.orders.at(-1)!.orderId, null);
  assert.equal((await h.at(D2, "09:09")).phase, "halted");
});
