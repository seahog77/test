import type { HostKvApi } from "@grok/agent-sdk/kv";
import { type Broker, type Calendar, type OcoRequest, type OrderRequest, type Quote, TossError } from "./broker.js";
import { addDays, kst, kstMs, type Mode, type Plan, planId, roundDown, roundUp, RULES, tickSize, won } from "./config.js";

type Reason = "entry" | "gap" | "take-profit" | "stop-loss" | "time" | "oco";

export type Tracked = {
  key: string;
  req: OrderRequest | null;
  orderId: string | null;
  side: "BUY" | "SELL";
  reason: Reason;
  quantity: number;
  sentAt: number;
  filled: number;
  avgPrice: number;
  open: boolean;
  status: string;
  /** The bot asked to cancel this order itself. */
  cancelRequested?: boolean;
};

type Oco = { req: OcoRequest; id: string | null; sentAt: number };

export type State = {
  planId: string;
  mode: Mode;
  phase: "watching" | "buying" | "holding" | "done" | "halted";
  exitDate: string | null;
  entryPrice: number | null;
  takeProfit: number | null;
  stopLoss: number | null;
  openingChecked: boolean;
  orders: Tracked[];
  oco: Oco | null;
  ocoCount: number;
  ocoFailures: number;
  sellFailures: number;
  lastQuote: (Quote & { seenAt: number }) | null;
  lastWatchHour: number | null;
  pauseWarned?: boolean;
  events: { at: number; text: string }[];
};

export const stateKey = (plan: Plan) => `jongbae:state:${planId(plan)}`;
export const PAUSE_KEY = "jongbae:paused";
const LEASE_KEY = "jongbae:lease";
const CAL_KEY = "jongbae:calendar";
/** Toss keeps a clientOrderId for 10 minutes. */
const RESEND_WINDOW_MS = 8 * 60_000;

const LABEL: Record<Reason, string> = {
  entry: "종베 매수",
  gap: "갭상승 익절",
  "take-profit": "+3% 익절",
  "stop-loss": "-2% 손절",
  time: "시간 청산",
  oco: "조건주문",
};

export type Deps = {
  kv: HostKvApi;
  plan: Plan;
  mode: Mode;
  brokerFor: (mode: Mode) => Broker;
  notify: (text: string) => Promise<void>;
  now?: () => number;
};

export function initialState(plan: Plan, mode: Mode): State {
  return {
    planId: planId(plan),
    mode,
    phase: "watching",
    exitDate: null,
    entryPrice: null,
    takeProfit: null,
    stopLoss: null,
    openingChecked: false,
    orders: [],
    oco: null,
    ocoCount: 0,
    ocoFailures: 0,
    sellFailures: 0,
    lastQuote: null,
    lastWatchHour: null,
    events: [],
  };
}

export async function loadState(kv: HostKvApi, plan: Plan, mode: Mode): Promise<State> {
  const stored = (await kv.get(stateKey(plan))) as State | undefined;
  if (!stored) return initialState(plan, mode);
  // Before any order exists the configured mode decides.
  if (stored.phase === "watching" && stored.mode !== mode) return initialState(plan, mode);
  // Turning live on discards an earlier paper run of the same plan.
  if (stored.mode === "paper" && mode === "live") return initialState(plan, mode);
  // A live position stays live so it is still sold if live is turned off.
  return stored;
}

export function remaining(state: State): number {
  return state.orders.reduce((n, o) => n + (o.side === "BUY" ? o.filled : -o.filled), 0);
}

class Halt extends Error {}
/** Another tick owns the lease, or trading was paused mid-tick. */
class Yield extends Error {}
class Paused extends Yield {}

const LEASE_MS = 180_000;
type LeaseValue = { until: number; owner: string };

class Lease {
  private constructor(
    private readonly kv: HostKvApi,
    private readonly clock: () => number,
    private readonly owner: string,
  ) {}

  static async acquire(kv: HostKvApi, clock: () => number): Promise<Lease | null> {
    const now = clock();
    const held = (await kv.get(LEASE_KEY)) as LeaseValue | undefined;
    if (held && held.until > now) return null;
    const lease = new Lease(kv, clock, `${now}-${Math.random().toString(36).slice(2)}`);
    await lease.write();
    return (await lease.held()) ? lease : null;
  }

  private write() {
    return this.kv.put(LEASE_KEY, { owner: this.owner, until: this.clock() + LEASE_MS });
  }

  private async held() {
    const held = (await this.kv.get(LEASE_KEY)) as LeaseValue | undefined;
    return held?.owner === this.owner && held.until > this.clock();
  }

  /** Extend the lease, or give up if it lapsed or moved to another tick. */
  async renew() {
    if (!(await this.held())) throw new Yield();
    await this.write();
  }

  async release() {
    const held = (await this.kv.get(LEASE_KEY)) as LeaseValue | undefined;
    if (held?.owner === this.owner) await this.kv.delete(LEASE_KEY);
  }
}

/** Renew the lease before every broker call. */
function guarded(broker: Broker, lease: Lease): Broker {
  return new Proxy(broker, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        await lease.renew();
        return value.apply(target, args);
      };
    },
  });
}

class Tick {
  private readonly broker: Broker;
  private readonly id: string;

  constructor(
    private readonly d: Deps,
    readonly s: State,
    private readonly now: number,
    private readonly lease: Lease,
    private paused: boolean,
  ) {
    this.broker = guarded(d.brokerFor(s.mode), lease);
    this.id = planId(d.plan);
  }

  private get plan() {
    return this.d.plan;
  }

  private async save() {
    await this.lease.renew();
    await this.d.kv.put(stateKey(this.plan), this.s as any);
  }

  /** Stop a normal tick that the user paused while it ran. */
  private async checkPause() {
    if (!this.paused && (await this.d.kv.get(PAUSE_KEY))) throw new Paused();
  }

  private async log(text: string) {
    this.s.events = [...this.s.events, { at: this.now, text }].slice(-30);
    await this.save();
    const tag = this.s.mode === "live" ? "[종베·실주문]" : "[종베·모의]";
    await this.d.notify(`${tag} ${this.plan.name} ${text}`);
  }

  private async halt(text: string): Promise<never> {
    this.s.phase = "halted";
    await this.log(`자동 매매를 멈췄습니다. 토스증권 앱에서 직접 확인하세요. 사유: ${text}`);
    throw new Halt(text);
  }

  private async finish(text: string) {
    this.s.phase = "done";
    await this.log(text);
  }

  private async calendar(): Promise<Calendar> {
    const { date } = kst(this.now);
    const cached = (await this.d.kv.get(CAL_KEY)) as Calendar | undefined;
    if (cached?.today.date === date) return cached;
    const cal = await this.broker.calendar(date);
    await this.d.kv.put(CAL_KEY, cal);
    return cal;
  }

  private async quote(): Promise<Quote> {
    const q = await this.broker.quote(this.plan.symbol);
    this.s.lastQuote = { ...q, seenAt: this.now };
    await this.save();
    return q;
  }

  async run() {
    const { date } = kst(this.now);
    if (this.s.phase === "done" || this.s.phase === "halted") return;
    if (this.paused) return this.whilePaused();
    if (this.s.pauseWarned) {
      this.s.pauseWarned = false;
      await this.save();
    }

    if (this.s.phase === "watching") {
      if (date < this.plan.entryDate) return;
      if (date > this.plan.entryDate || this.now >= kstMs(date, RULES.entryUntil)) {
        return this.finish(`${this.plan.entryDate} 매수 시간이 지나 이번 종베는 건너뜁니다.`);
      }
      if (kst(this.now).minutes < 15 * 60 + 40) return;
      return this.watch();
    }
    if (this.s.phase === "buying") return this.settleBuy();
    return this.manage();
  }

  /** While paused, only wind down orders that were already sent. */
  async whilePaused() {
    this.paused = true;
    if (this.s.phase === "buying") return this.settleBuy();
    if (this.s.phase !== "holding") return;

    if (this.s.oco && !this.s.oco.id) await this.syncOco();
    for (const o of this.s.orders.filter((o) => o.side === "SELL" && o.open)) {
      if (!(await this.sync(o))) return;
    }
    if (this.s.oco || remaining(this.s) <= 0 || this.s.orders.some((o) => o.open)) return;

    // Keep the resting protection on shares the bot still holds.
    if (this.s.ocoFailures < 3) await this.armOco((await this.quote()).price);
    if (!this.s.oco && !this.s.pauseWarned) {
      this.s.pauseWarned = true;
      await this.log(`중지 중입니다. 조건주문 없이 ${remaining(this.s)}주를 보유하고 있으니 토스증권 앱에서 확인하세요.`);
    }
  }

  // ---- entry ----

  private async watch() {
    const cal = await this.calendar();
    const after = cal.today.after;
    if (!after || !cal.next.regular) return this.finish("오늘 또는 다음 거래일에 매매할 장이 없어 건너뜁니다.");
    if (this.now < after.auctionEnd) return;

    const q = await this.quote();
    const entryAt = kstMs(this.plan.entryDate, RULES.entryAt);
    if (this.now < entryAt) {
      const hour = Math.floor(kst(this.now).minutes / 60);
      if (this.s.lastWatchHour !== hour) {
        this.s.lastWatchHour = hour;
        await this.log(`애프터마켓 감시 중: ${won(q.price)} (매수 기준 ${won(this.plan.minEntryPrice)} 이상, ${RULES.entryAt} 판단)`);
      }
      return;
    }

    if (q.at === null || this.now - q.at > RULES.maxQuoteAgeMs) return; // Wait for a fresh print.
    if (q.price < this.plan.minEntryPrice) {
      return this.finish(`${won(q.price)}으로 기준가 ${won(this.plan.minEntryPrice)} 아래라 매수하지 않습니다.`);
    }

    const ask = (await this.broker.bestAsk(this.plan.symbol)) ?? q.price;
    const cap = roundDown(q.price * (1 + RULES.entrySlippage));
    const price = Math.min(cap, ask + tickSize(ask));
    if (price < this.plan.minEntryPrice) return;

    const cash = await this.broker.buyingPower();
    const budget = Math.min(this.plan.budget, cash * 0.998);
    const quantity = Math.floor(budget / price);
    if (quantity < 1) return this.finish(`매수 가능 금액 ${won(cash)}이 부족해 매수하지 않습니다.`);

    await this.checkPause();
    this.s.exitDate = cal.next.date;
    this.s.phase = "buying";
    const order = await this.place("entry", { side: "BUY", orderType: "LIMIT", quantity, price });
    if (!order) return this.finish("매수 주문이 거절되어 이번 종베는 건너뜁니다.");
    await this.log(`매수 주문 ${quantity}주, 지정가 ${won(price)} (최대 ${won(price * quantity)})`);
    await this.settleBuy();
  }

  private async settleBuy() {
    const order = this.s.orders.filter((o) => o.side === "BUY").at(-1);
    if (!order) return this.finish("매수 주문이 없어 종료합니다.");
    if (!(await this.sync(order))) return;

    const cancelAt = kstMs(this.plan.entryDate, RULES.cancelBuyAt);
    if (order.open && (this.paused || this.now >= cancelAt)) await this.cancel(order);
    if (order.open) return;

    if (order.filled === 0) return this.finish("매수 주문이 체결되지 않아 종료합니다.");
    const entry = order.avgPrice;
    if (!(entry > 0)) await this.halt("매수 체결가를 읽지 못했습니다.");
    this.s.entryPrice = entry;
    this.s.takeProfit = roundUp(entry * (1 + RULES.takeProfitRate));
    this.s.stopLoss = roundDown(entry * (1 + RULES.stopLossRate));
    this.s.phase = "holding";
    await this.log(
      `매수 체결 ${order.filled}주 @ ${won(entry)}. 익절 ${won(this.s.takeProfit)}, 손절 ${won(this.s.stopLoss)}, ${this.s.exitDate} ${RULES.exitUntil} 전량 정리`,
    );
    await this.armOco(entry);
  }

  // ---- orders ----

  private async place(reason: Reason, o: Omit<OrderRequest, "clientOrderId" | "symbol">): Promise<Tracked | null> {
    const key = `jb-${this.id}-o${this.s.orders.length}`;
    const order: Tracked = {
      key,
      req: { clientOrderId: key, symbol: this.plan.symbol, ...o },
      orderId: null,
      side: o.side,
      reason,
      quantity: o.quantity,
      sentAt: this.now,
      filled: 0,
      avgPrice: 0,
      open: true,
      status: "SENDING",
    };
    this.s.orders.push(order);
    await this.save();
    if (await this.d.kv.get(PAUSE_KEY)) {
      // Nothing was sent yet.
      order.open = false;
      order.status = "REFUSED";
      if (o.side === "BUY") this.s.phase = "watching";
      await this.save();
      throw new Paused();
    }
    try {
      order.orderId = await this.broker.createOrder(order.req!);
      order.status = "PENDING";
    } catch (e) {
      if (!(e instanceof TossError) || e.ambiguous) throw e;
      // Definitely refused. Keep the record so the next key is new.
      order.open = false;
      order.status = "REFUSED";
      if (o.side === "BUY" && (e.blocked || e.status === 429)) this.s.phase = "watching";
      if (e.blocked || (o.side === "BUY" && e.status === 429)) {
        await this.save();
        throw e;
      }
      await this.log(`${LABEL[reason]} 주문 거절: ${e.message}`);
      return null;
    }
    await this.save();
    return order;
  }

  /** Refresh one order. False when its placement is still unknown. */
  private async sync(order: Tracked): Promise<boolean> {
    if (!order.open) return true;
    if (!order.orderId) {
      if (!order.req) await this.halt("주문 정보가 없습니다.");
      if (this.paused) {
        if (!(await this.recover(order))) return false;
        return this.sync(order);
      }
      const late = order.side === "BUY" && this.now >= kstMs(this.plan.entryDate, RULES.cancelBuyAt);
      if (late || this.now - order.sentAt > RESEND_WINDOW_MS) {
        await this.halt(`${LABEL[order.reason]} 주문의 접수 여부를 알 수 없습니다.`);
      }
      await this.checkPause();
      try {
        order.orderId = await this.broker.createOrder(order.req!);
        await this.log(`${LABEL[order.reason]} 주문 접수를 확인했습니다.`);
      } catch (e) {
        if (e instanceof TossError && e.code === "idempotency-key-conflict") await this.halt("같은 주문 키에 다른 내용이 있습니다.");
        throw e;
      }
    }
    let view;
    try {
      view = await this.broker.getOrder(order.orderId);
    } catch (e) {
      if (e instanceof TossError && e.code === "order-state-unknown") await this.halt(e.message);
      throw e;
    }
    Object.assign(order, view);
    if (!order.open && order.side === "SELL") {
      if (order.filled > 0) this.s.sellFailures = 0;
      else if (order.reason !== "oco" && !order.cancelRequested) this.s.sellFailures++;
    }
    await this.save();
    if (!order.open && order.side === "SELL" && order.filled > 0) {
      const pnl = (order.avgPrice - this.s.entryPrice!) * order.filled;
      await this.log(`${LABEL[order.reason]} 체결 ${order.filled}주 @ ${won(order.avgPrice)} (손익 ${won(pnl)}, 비용 제외)`);
    }
    return true;
  }

  /** Find an unconfirmed order without sending anything. */
  private async recover(order: Tracked): Promise<boolean> {
    const tracked = new Set(this.s.orders.map((o) => o.orderId));
    const found = (await this.broker.findOrders(order.req!, order.sentAt)).filter((id) => !tracked.has(id));
    if (found.length > 1) await this.halt(`${LABEL[order.reason]} 주문과 같은 주문이 여러 건 있습니다.`);
    if (!found.length) {
      if (this.now - order.sentAt < RESEND_WINDOW_MS) return false;
      await this.halt(`${LABEL[order.reason]} 주문의 접수 여부를 알 수 없습니다.`);
    }
    order.orderId = found[0];
    await this.log(`${LABEL[order.reason]} 주문이 접수된 것을 확인했습니다.`);
    return true;
  }

  private async cancel(order: Tracked) {
    if (!order.open || !order.orderId) return;
    order.cancelRequested = true;
    await this.save();
    try {
      await this.broker.cancelOrder(order.orderId);
    } catch (e) {
      // After the session closes a DAY order expires on its own.
      if (!(e instanceof TossError && (e.code === "order-hours-closed" || e.code === "already-processing"))) throw e;
    }
    await this.sync(order);
  }

  // ---- OCO ----

  private async armOco(price: number) {
    const quantity = remaining(this.s);
    const tp = this.s.takeProfit!;
    const sl = this.s.stopLoss!;
    if (this.s.oco || quantity <= 0 || !(tp > price && price > sl)) return;
    if (this.s.ocoFailures >= 3) return;
    // Once an OCO has fired the bot sells the rest itself, unless it is paused.
    if (!this.paused && this.s.orders.some((o) => o.reason === "oco")) return;

    const key = `jb-${this.id}-oco${this.s.ocoCount++}`;
    const oco: Oco = {
      id: null,
      sentAt: this.now,
      req: {
        clientOrderId: key,
        symbol: this.plan.symbol,
        quantity,
        expireDate: addDays(this.s.exitDate!, 7),
        takeProfit: tp,
        stopLoss: sl,
        stopOrderPrice: roundDown(sl * (1 - RULES.stopOrderSlippage)),
      },
    };
    this.s.oco = oco;
    await this.save();
    await this.createOco(oco);
  }

  private async createOco(oco: Oco) {
    try {
      oco.id = await this.broker.createOco(oco.req);
    } catch (e) {
      if (!(e instanceof TossError) || e.ambiguous) throw e;
      this.s.oco = null;
      // Refusals are transient-safe but capped so the bot cannot spam the API.
      if (!e.blocked && e.status !== 429) this.s.ocoFailures++;
      await this.log(`조건주문을 걸지 못했습니다. 봇이 직접 감시합니다. (${e.message})`);
      if (e.blocked) throw e;
      return;
    }
    await this.log(`조건주문 ${oco.req.quantity}주 설정: 익절 ${won(oco.req.takeProfit)} / 손절 ${won(oco.req.stopLoss)}`);
  }

  /** Follow the OCO. Returns false while its state is in flux. */
  private async syncOco(): Promise<boolean> {
    const oco = this.s.oco;
    if (!oco) return true;
    if (!oco.id) {
      if (this.now - oco.sentAt > RESEND_WINDOW_MS) await this.halt("조건주문 접수 여부를 알 수 없습니다.");
      try {
        oco.id = await this.broker.createOco(oco.req);
        await this.save();
      } catch (e) {
        if (e instanceof TossError && e.status === 400 || (e instanceof TossError && e.status === 422 && !e.ambiguous)) {
          // The first attempt was ambiguous, so a refusal now is not proof it was never created.
          await this.halt(`조건주문 확인 실패: ${e.message}`);
        }
        throw e;
      }
    }
    const view = await this.broker.getOco(oco.id);
    if (!view) {
      this.s.oco = null;
      this.s.ocoFailures = 3;
      await this.log("조건주문이 사라져 봇이 직접 감시합니다.");
      return true;
    }
    if (view.status === "ORDERING") return false;
    if (view.triggeredOrderId) {
      const leg: Tracked = {
        key: `oco-${oco.id}`,
        req: null,
        orderId: view.triggeredOrderId,
        side: "SELL",
        reason: "oco",
        quantity: oco.req.quantity,
        sentAt: this.now,
        filled: 0,
        avgPrice: 0,
        open: true,
        status: "PENDING",
      };
      this.s.orders.push(leg);
      this.s.oco = null;
      await this.log("조건주문이 발동했습니다.");
      await this.sync(leg);
      return true;
    }
    if (view.status === "EXPIRED" || view.status === "COMPLETED") {
      this.s.oco = null;
      await this.save();
    }
    return true;
  }

  /** Remove the OCO before the bot sells by itself. */
  private async disarmOco(): Promise<boolean> {
    const oco = this.s.oco;
    if (!oco?.id) return !oco;
    try {
      await this.broker.cancelOco(oco.id);
    } catch (e) {
      if (e instanceof TossError && (e.status === 409 || e.status === 422)) return false;
      throw e;
    }
    // Cancel does not touch an order the OCO already triggered.
    const after = await this.broker.getOco(oco.id);
    if (after?.triggeredOrderId || after?.status === "ORDERING") {
      await this.syncOco();
      return false;
    }
    if (after && (after.status === "WATCHING" || after.status === "PAUSED")) return false;
    this.s.oco = null;
    await this.log("조건주문을 해제했습니다.");
    return true;
  }

  // ---- exit ----

  private async manage() {
    const { date } = kst(this.now);
    if (!(await this.syncOco())) return;

    for (const o of this.s.orders.filter((o) => o.side === "SELL" && o.open)) await this.sync(o);
    await this.checkPause();

    if (remaining(this.s) <= 0) {
      if (!(await this.disarmOco())) return;
      const pnl = this.s.orders
        .filter((o) => o.side === "SELL")
        .reduce((n, o) => n + (o.avgPrice - this.s.entryPrice!) * o.filled, 0);
      return this.finish(`전량 매도 완료. 합계 손익 ${won(pnl)} (비용 제외)`);
    }

    if (date < this.s.exitDate!) {
      if (!this.s.oco) await this.armOco((await this.quote()).price);
      return;
    }

    const cal = await this.calendar();
    const regular = cal.today.regular;
    if (!regular || this.now < regular.start || this.now >= regular.end) return;

    const q = await this.quote();
    const fresh = q.at !== null ? q.at >= regular.start : this.now >= regular.start + 2 * 60_000;
    if (!fresh && this.now < regular.start + 5 * 60_000) return;

    const tp = this.s.takeProfit!;
    const sl = this.s.stopLoss!;
    const cutoff = Math.max(kstMs(date, RULES.exitUntil), regular.start + 90 * 60_000);

    let reason: Reason | null = null;
    if (q.price <= sl) reason = "stop-loss";
    else if (q.price >= tp) reason = "take-profit";
    else if (date > this.s.exitDate! || this.now >= cutoff) reason = "time";

    const pending = this.s.orders.filter((o) => o.side === "SELL" && o.open);
    if (pending.length) {
      for (const o of pending) {
        // Replace a stale OCO limit, or a gap sale once the position must go.
        const stale = o.reason === "oco" ? this.now - o.sentAt >= 60_000 : this.now - o.sentAt >= 2 * 60_000;
        if (stale || (reason && o.reason === "gap")) {
          await this.checkPause();
          await this.cancel(o);
        }
      }
      if (pending.some((o) => o.open)) return;
      if (remaining(this.s) <= 0) return;
    }

    if (!reason && this.s.orders.some((o) => o.reason === "oco")) reason = "oco";
    if (reason) {
      await this.sell(reason, remaining(this.s));
      return;
    }

    const gapAttempt = this.s.orders.find((o) => o.reason === "gap" && o.status !== "REFUSED");
    const gapQty = Math.max(1, Math.floor(this.bought() / 2));
    const gapFilled = this.s.orders.filter((o) => o.reason === "gap").reduce((n, o) => n + o.filled, 0);

    if (!this.s.openingChecked) {
      if (q.price > this.s.entryPrice!) {
        return this.sellGap(gapQty, q.price);
      }
      this.s.openingChecked = true;
      await this.log(`시가 ${won(q.price)}로 갭상승이 아니어서 익절·손절선을 감시합니다.`);
    } else if (gapAttempt && gapFilled < gapQty && this.now - gapAttempt.sentAt < 5 * 60_000 && q.price > this.s.entryPrice!) {
      return this.sellGap(gapQty - gapFilled, q.price);
    }

    if (!this.s.oco) await this.armOco(q.price);
  }

  private async sellGap(quantity: number, price: number) {
    if (!(await this.sell("gap", quantity))) return;
    const busy = this.s.orders.some((o) => o.side === "SELL" && o.open);
    if (!busy && remaining(this.s) > 0) await this.armOco(price);
  }

  private bought() {
    return this.s.orders.filter((o) => o.side === "BUY").reduce((n, o) => n + o.filled, 0);
  }

  private async sell(reason: Reason, wanted: number): Promise<boolean> {
    await this.checkPause();
    if (this.s.sellFailures >= RULES.maxSellFailures) await this.halt("매도 주문이 계속 실패했습니다.");
    if (!(await this.disarmOco())) return false;

    const quantity = Math.min(wanted, remaining(this.s), await this.broker.sellable(this.plan.symbol));
    if (quantity <= 0) {
      this.s.sellFailures++;
      await this.log("판매 가능 수량이 없어 매도를 미룹니다.");
      return false;
    }
    // Marked before sending so an unclear gap order is never doubled.
    const before = this.s.openingChecked;
    if (reason === "gap") this.s.openingChecked = true;
    let order: Tracked | null;
    try {
      order = await this.place(reason, { side: "SELL", orderType: "MARKET", quantity });
    } catch (e) {
      if (this.s.orders.at(-1)?.status === "REFUSED") {
        this.s.openingChecked = before;
        await this.save();
      }
      throw e;
    }
    if (!order) {
      this.s.openingChecked = before;
      this.s.sellFailures++;
      await this.save();
      return false;
    }
    await this.log(`${LABEL[reason]} 매도 주문 ${quantity}주`);
    await this.sync(order);
    return true;
  }
}

export async function tick(d: Deps): Promise<State | null> {
  const clock = d.now ?? Date.now;
  const now = clock();
  const lease = await Lease.acquire(d.kv, clock);
  if (!lease) return null;

  try {
    const state = await loadState(d.kv, d.plan, d.mode);
    const paused = Boolean(await d.kv.get(PAUSE_KEY));
    const t = new Tick(d, state, now, lease, paused);
    try {
      try {
        await t.run();
      } catch (e) {
        if (!(e instanceof Paused)) throw e;
        await t.whilePaused();
      }
    } catch (e) {
      if (!(e instanceof Halt) && !(e instanceof Yield)) throw e;
    }
    return state;
  } finally {
    await lease.release();
  }
}
