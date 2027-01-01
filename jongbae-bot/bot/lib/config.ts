import * as z from "zod/v4";

/** Hard ceiling for one entry. A plan can lower it but never raise it. */
export const MAX_BUDGET_KRW = 3_000_000;

const planSchema = z.object({
  symbol: z.string().regex(/^[0-9A-Z]{6}$/),
  name: z.string().min(1),
  entryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  minEntryPrice: z.number().int().positive(),
  budget: z.number().int().positive().max(MAX_BUDGET_KRW).default(MAX_BUDGET_KRW),
});

export type Plan = z.infer<typeof planSchema>;
export type Mode = "paper" | "live";

const DEFAULT_PLAN = {
  symbol: "006400",
  name: "삼성SDI",
  entryDate: "2026-12-29",
  minEntryPrice: 454_000,
};

/** KST clock times and exit rules shared by every plan. */
export const RULES = {
  entryAt: "19:50",
  entryUntil: "19:55",
  cancelBuyAt: "19:58",
  exitUntil: "11:30",
  takeProfitRate: 0.03,
  stopLossRate: -0.02,
  entrySlippage: 0.005,
  stopOrderSlippage: 0.005,
  maxQuoteAgeMs: 10 * 60_000,
  maxSellFailures: 5,
};

export function loadPlan(env: NodeJS.ProcessEnv = process.env): Plan {
  const raw = env.JONGBAE_PLAN?.trim();
  return planSchema.parse(raw ? JSON.parse(raw) : DEFAULT_PLAN);
}

export function loadMode(env: NodeJS.ProcessEnv = process.env): Mode {
  return env.JONGBAE_LIVE?.trim() === "true" ? "live" : "paper";
}

export const planId = (plan: Plan) =>
  `${plan.entryDate.replaceAll("-", "")}-${plan.symbol}`;

export function missingSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    "TOSSINVEST_CLIENT_ID",
    "TOSSINVEST_CLIENT_SECRET",
    "TELEGRAM_BOT_TOKEN",
    "TELEGRAM_CHAT_ID",
  ].filter((name) => !env[name]?.trim());
}

/** KST calendar date and minutes since midnight. */
export function kst(now: number) {
  const iso = new Date(now + 9 * 3_600_000).toISOString();
  const minutes = Number(iso.slice(11, 13)) * 60 + Number(iso.slice(14, 16));
  return { date: iso.slice(0, 10), minutes, time: iso.slice(11, 16) };
}

export function kstMs(date: string, hhmm: string): number {
  return Date.parse(`${date}T${hhmm}:00+09:00`);
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

export function tickSize(price: number): number {
  if (price < 2_000) return 1;
  if (price < 5_000) return 5;
  if (price < 20_000) return 10;
  if (price < 50_000) return 50;
  if (price < 200_000) return 100;
  if (price < 500_000) return 500;
  return 1_000;
}

export function roundDown(price: number): number {
  const t = tickSize(price);
  return Math.floor(price / t + 1e-9) * t;
}

export function roundUp(price: number): number {
  const t = tickSize(price);
  return Math.ceil(price / t - 1e-9) * t;
}

export const won = (n: number) => `${Math.round(n).toLocaleString("en-US")}원`;
