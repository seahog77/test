import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { HostKvApi } from "@grok/agent-sdk/kv";
import { kst, MAX_BUDGET_KRW } from "./config.js";

export class TossError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly requestId = "",
  ) {
    super(`${status || "network"} ${code}: ${message}`);
  }

  get blocked() {
    return this.status === 403;
  }

  /** True when Toss may still have accepted the request. */
  get ambiguous() {
    return (
      this.status === 0 ||
      this.status >= 500 ||
      this.code === "request-in-progress" ||
      this.code === "already-processing" ||
      this.code === "idempotency-key-conflict"
    );
  }
}

export type Quote = { price: number; at: number | null };
export type Session = { start: number; auctionEnd: number; end: number };
export type MarketDay = { date: string; regular: Session | null; after: Session | null };
export type Calendar = { today: MarketDay; next: MarketDay };
export type OrderRequest = {
  clientOrderId: string;
  symbol: string;
  side: "BUY" | "SELL";
  orderType: "LIMIT" | "MARKET";
  quantity: number;
  price?: number;
};
export type OrderView = { status: string; filled: number; avgPrice: number; open: boolean };
export type OcoRequest = {
  clientOrderId: string;
  symbol: string;
  quantity: number;
  expireDate: string;
  takeProfit: number;
  stopLoss: number;
  stopOrderPrice: number;
};
export type OcoView = { status: string; triggeredOrderId: string | null };

export interface Market {
  quote(symbol: string): Promise<Quote>;
  bestAsk(symbol: string): Promise<number | null>;
  calendar(date: string): Promise<Calendar>;
}

export interface Broker extends Market {
  buyingPower(): Promise<number>;
  sellable(symbol: string): Promise<number>;
  createOrder(req: OrderRequest): Promise<string>;
  /** Ids of orders that look like `req`, placed around `since`. */
  findOrders(req: OrderRequest, since: number): Promise<string[]>;
  getOrder(id: string): Promise<OrderView>;
  cancelOrder(id: string): Promise<void>;
  createOco(req: OcoRequest): Promise<string>;
  getOco(id: string): Promise<OcoView | null>;
  cancelOco(id: string): Promise<void>;
}

export function assertOrder(req: OrderRequest): void {
  if (!Number.isInteger(req.quantity) || req.quantity <= 0) {
    throw new TossError(400, "local-guard", "invalid quantity");
  }
  if (req.side === "BUY") {
    if (req.orderType !== "LIMIT" || !req.price) {
      throw new TossError(400, "local-guard", "buy must be a limit order");
    }
    if (req.price * req.quantity > MAX_BUDGET_KRW) {
      throw new TossError(400, "local-guard", "buy exceeds budget");
    }
  }
}

const OPEN = new Set(["PENDING", "PENDING_CANCEL", "PENDING_REPLACE", "PARTIAL_FILLED"]);
const CLOSED = new Set(["FILLED", "CANCELED", "REJECTED"]);
/** Separate records Toss creates for a refused cancel or replace. */
const AUXILIARY = new Set(["CANCEL_REJECTED", "REPLACE_REJECTED"]);

const BASE_URL = "https://openapi.tossinvest.com";
const TOKEN_KEY = "jongbae:toss-token";

type TossOptions = {
  clientId: string;
  clientSecret: string;
  accountSeq?: string;
  kv: HostKvApi;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

function session(raw: any): Session | null {
  if (!raw) return null;
  const start = Date.parse(raw.startTime);
  return {
    start,
    auctionEnd: raw.singlePriceAuctionEndTime ? Date.parse(raw.singlePriceAuctionEndTime) : start,
    end: Date.parse(raw.endTime),
  };
}

function marketDay(raw: any): MarketDay {
  return {
    date: raw.date,
    regular: session(raw.integrated?.regularMarket),
    after: session(raw.integrated?.afterMarket),
  };
}

export class TossBroker implements Broker {
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly key: Buffer;
  private token: string | undefined;
  private accountSeq: string | undefined;

  constructor(private readonly opts: TossOptions) {
    this.fetch = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.accountSeq = opts.accountSeq || undefined;
    this.key = createHash("sha256").update(`${opts.clientId}:${opts.clientSecret}`).digest();
  }

  private async send(path: string, init: RequestInit): Promise<{ status: number; body: any; headers: Headers }> {
    try {
      const res = await this.fetch(BASE_URL + path, { ...init, signal: AbortSignal.timeout(10_000) });
      const text = await res.text();
      let body: any = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }
      return { status: res.status, body, headers: res.headers };
    } catch (e) {
      throw new TossError(0, "network", e instanceof Error ? e.name : "fetch failed");
    }
  }

  private async issueToken(): Promise<string> {
    const res = await this.send("/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.opts.clientId,
        client_secret: this.opts.clientSecret,
      }).toString(),
    });
    if (res.status !== 200 || !res.body?.access_token) {
      const err = res.body?.error;
      const code = typeof err === "string" ? err : (err?.code ?? "token-failed");
      throw new TossError(res.status, code, res.body?.error_description ?? err?.message ?? "");
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([cipher.update(res.body.access_token, "utf8"), cipher.final()]);
    await this.opts.kv.put(TOKEN_KEY, {
      exp: this.now() + (Number(res.body.expires_in ?? 86_400) - 300) * 1000,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    });
    this.token = res.body.access_token;
    return res.body.access_token;
  }

  private async getToken(): Promise<string> {
    if (this.token) return this.token;
    const cached = (await this.opts.kv.get(TOKEN_KEY)) as any;
    if (cached && cached.exp > this.now()) {
      try {
        const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(cached.iv, "base64"));
        decipher.setAuthTag(Buffer.from(cached.tag, "base64"));
        this.token = Buffer.concat([
          decipher.update(Buffer.from(cached.data, "base64")),
          decipher.final(),
        ]).toString("utf8");
        return this.token;
      } catch {
        // Keys were rotated; issue a fresh token.
      }
    }
    return this.issueToken();
  }

  private async account(): Promise<string> {
    if (this.accountSeq) return this.accountSeq;
    const accounts = (await this.request("GET", "/api/v1/accounts")) ?? [];
    if (accounts.length !== 1) {
      throw new TossError(400, "local-guard", `계좌가 ${accounts.length}개입니다. TOSSINVEST_ACCOUNT_SEQ를 지정하세요.`);
    }
    this.accountSeq = String(accounts[0].accountSeq);
    return this.accountSeq;
  }

  private async request(
    method: string,
    path: string,
    { body, account = false }: { body?: unknown; account?: boolean } = {},
  ): Promise<any> {
    const seq = account ? await this.account() : undefined;
    let token = await this.getToken();
    let reissued = false;
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { authorization: `Bearer ${token}` };
      if (seq) headers["X-Tossinvest-Account"] = seq;
      if (body !== undefined) headers["content-type"] = "application/json";
      const res = await this.send(path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (res.status >= 200 && res.status < 300) {
        if (res.status === 204) return null;
        if (!res.body || !("result" in res.body)) {
          throw new TossError(0, "bad-response", `${method} ${path}`);
        }
        return res.body.result;
      }
      if (res.status === 401 && !reissued) {
        reissued = true;
        token = await this.issueToken();
        continue;
      }
      if (res.status === 429 && attempt < 2) {
        const wait = Number(res.headers.get("retry-after") ?? 1);
        await this.sleep(Math.min(Math.max(wait || 1, 1), 3) * 1000);
        continue;
      }
      const err = res.body?.error ?? {};
      throw new TossError(res.status, err.code ?? "unknown", err.message ?? "", err.requestId ?? "");
    }
  }

  async quote(symbol: string): Promise<Quote> {
    const rows = await this.request("GET", `/api/v1/prices?symbols=${symbol}`);
    const row = rows?.find((r: any) => r.symbol === symbol);
    const price = Number(row?.lastPrice);
    if (!(price > 0)) throw new TossError(0, "bad-response", "no price");
    if (row.timestamp) return { price, at: Date.parse(row.timestamp) };
    // Without a timestamp, date the quote by the latest trade.
    const trades = (await this.request("GET", `/api/v1/trades?symbol=${symbol}&count=1`)) ?? [];
    const last = trades[0]?.timestamp;
    return { price, at: last ? Date.parse(last) : null };
  }

  async bestAsk(symbol: string): Promise<number | null> {
    const book = await this.request("GET", `/api/v1/orderbook?symbol=${symbol}`);
    const asks = (book?.asks ?? []).map((a: any) => Number(a.price)).filter((p: number) => p > 0);
    return asks.length ? Math.min(...asks) : null;
  }

  async calendar(date: string): Promise<Calendar> {
    const r = await this.request("GET", `/api/v1/market-calendar/KR?date=${date}`);
    return { today: marketDay(r.today), next: marketDay(r.nextBusinessDay) };
  }

  async buyingPower(): Promise<number> {
    const r = await this.request("GET", "/api/v1/buying-power?currency=KRW", { account: true });
    return Number(r.cashBuyingPower);
  }

  async sellable(symbol: string): Promise<number> {
    const r = await this.request("GET", `/api/v1/sellable-quantity?symbol=${symbol}`, { account: true });
    return Number(r.sellableQuantity);
  }

  async createOrder(req: OrderRequest): Promise<string> {
    assertOrder(req);
    const body: Record<string, string> = {
      clientOrderId: req.clientOrderId,
      symbol: req.symbol,
      side: req.side,
      orderType: req.orderType,
      timeInForce: "DAY",
      quantity: String(req.quantity),
    };
    if (req.orderType === "LIMIT") body.price = String(req.price);
    const r = await this.request("POST", "/api/v1/orders", { body, account: true });
    return r.orderId;
  }

  async findOrders(req: OrderRequest, since: number): Promise<string[]> {
    const date = kst(since).date;
    const ids: string[] = [];
    for (const status of ["OPEN", "CLOSED"]) {
      let cursor: string | null = null;
      do {
        const q = new URLSearchParams({ status, symbol: req.symbol, from: date, to: date, limit: "100" });
        if (cursor) q.set("cursor", cursor);
        const page = await this.request("GET", `/api/v1/orders?${q}`, { account: true });
        for (const o of page.orders ?? []) {
          const at = Date.parse(o.orderedAt);
          // An unfilled rejection may be left over from an earlier refused attempt.
          if (AUXILIARY.has(o.status)) continue;
          if (o.status === "REJECTED" && !(Number(o.execution?.filledQuantity ?? 0) > 0)) continue;
          if (
            o.side === req.side &&
            o.orderType === req.orderType &&
            Number(o.quantity) === req.quantity &&
            (req.orderType !== "LIMIT" || Number(o.price) === req.price) &&
            at >= since - 60_000 &&
            at <= since + 5 * 60_000
          ) {
            ids.push(o.orderId);
          }
        }
        cursor = status === "CLOSED" && page.hasNext ? page.nextCursor : null;
      } while (cursor);
    }
    return [...new Set(ids)];
  }

  async getOrder(id: string): Promise<OrderView> {
    const r = await this.request("GET", `/api/v1/orders/${encodeURIComponent(id)}`, { account: true });
    if (!OPEN.has(r.status) && !CLOSED.has(r.status)) {
      throw new TossError(422, "order-state-unknown", `주문 상태 ${r.status}`);
    }
    let open = OPEN.has(r.status);
    if (r.status === "PARTIAL_FILLED") {
      // PARTIAL_FILLED is used by both open and finished orders.
      const list = await this.request("GET", `/api/v1/orders?status=OPEN&symbol=${r.symbol}`, { account: true });
      open = (list.orders ?? []).some((o: any) => o.orderId === id);
    }
    return {
      status: r.status,
      filled: Number(r.execution?.filledQuantity ?? 0),
      avgPrice: Number(r.execution?.averageFilledPrice ?? 0),
      open,
    };
  }

  async cancelOrder(id: string): Promise<void> {
    try {
      await this.request("POST", `/api/v1/orders/${encodeURIComponent(id)}/cancel`, { body: {}, account: true });
    } catch (e) {
      if (e instanceof TossError && ["already-filled", "already-canceled", "already-rejected"].includes(e.code)) return;
      throw e;
    }
  }

  async createOco(req: OcoRequest): Promise<string> {
    const r = await this.request("POST", "/api/v1/conditional-orders", {
      account: true,
      body: {
        clientOrderId: req.clientOrderId,
        symbol: req.symbol,
        type: "OCO",
        quantity: String(req.quantity),
        orderType: "LIMIT",
        expireDate: req.expireDate,
        first: { orderSide: "SELL", triggerPrice: String(req.takeProfit), orderPrice: String(req.takeProfit) },
        second: { orderSide: "SELL", triggerPrice: String(req.stopLoss), orderPrice: String(req.stopOrderPrice) },
      },
    });
    return r.conditionalOrderId;
  }

  async getOco(id: string): Promise<OcoView | null> {
    try {
      const r = await this.request("GET", `/api/v1/conditional-orders/${encodeURIComponent(id)}`, { account: true });
      return { status: r.status, triggeredOrderId: r.first?.triggeredOrderId ?? r.second?.triggeredOrderId ?? null };
    } catch (e) {
      if (e instanceof TossError && e.status === 404) return null;
      throw e;
    }
  }

  async cancelOco(id: string): Promise<void> {
    try {
      await this.request("DELETE", `/api/v1/conditional-orders/${encodeURIComponent(id)}`, { account: true });
    } catch (e) {
      if (e instanceof TossError && e.status === 404) return;
      throw e;
    }
  }
}

/** Real market data with simulated fills, kept in kv. */
export class PaperBroker implements Broker {
  private static readonly KEY = "jongbae:paper-book";

  constructor(
    private readonly market: Market,
    private readonly kv: HostKvApi,
  ) {}

  private async book(): Promise<{ orders: Record<string, any>; ocos: Record<string, any> }> {
    return ((await this.kv.get(PaperBroker.KEY)) as any) ?? { orders: {}, ocos: {} };
  }

  quote(symbol: string) {
    return this.market.quote(symbol);
  }
  bestAsk(symbol: string) {
    return this.market.bestAsk(symbol);
  }
  calendar(date: string) {
    return this.market.calendar(date);
  }
  async buyingPower() {
    return MAX_BUDGET_KRW * 2;
  }
  async sellable(symbol: string) {
    const { orders } = await this.book();
    return Object.values(orders)
      .filter((o) => o.symbol === symbol)
      .reduce((n, o) => n + (o.side === "BUY" ? o.filled : -o.filled), 0);
  }

  async createOrder(req: OrderRequest): Promise<string> {
    assertOrder(req);
    const book = await this.book();
    const id = `paper-${req.clientOrderId}`;
    if (book.orders[id]) return id;
    const last = (await this.market.quote(req.symbol)).price;
    const avgPrice = req.side === "BUY" ? Math.min(last, req.price!) : last;
    book.orders[id] = { symbol: req.symbol, side: req.side, status: "FILLED", filled: req.quantity, avgPrice, open: false };
    await this.kv.put(PaperBroker.KEY, book);
    return id;
  }

  async findOrders(req: OrderRequest): Promise<string[]> {
    const id = `paper-${req.clientOrderId}`;
    return (await this.book()).orders[id] ? [id] : [];
  }

  async getOrder(id: string): Promise<OrderView> {
    const o = (await this.book()).orders[id];
    if (!o) throw new TossError(404, "order-not-found", id);
    return { status: o.status, filled: o.filled, avgPrice: o.avgPrice, open: o.open };
  }

  async cancelOrder() {}

  async createOco(req: OcoRequest): Promise<string> {
    const book = await this.book();
    const id = `paper-${req.clientOrderId}`;
    book.ocos[id] ??= { symbol: req.symbol, status: "WATCHING", triggeredOrderId: null };
    await this.kv.put(PaperBroker.KEY, book);
    return id;
  }

  async getOco(id: string): Promise<OcoView | null> {
    const o = (await this.book()).ocos[id];
    return o ? { status: o.status, triggeredOrderId: o.triggeredOrderId } : null;
  }

  async cancelOco(id: string): Promise<void> {
    const book = await this.book();
    delete book.ocos[id];
    await this.kv.put(PaperBroker.KEY, book);
  }
}
