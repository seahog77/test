import { defineTool } from "@grok/agent-sdk/tools";
import * as z from "zod/v4";
import { kst, loadMode, loadPlan, missingSecrets, RULES } from "../lib/config.js";
import { ERROR_KEY, IP_KEY } from "../lib/runtime.js";
import { loadState, PAUSE_KEY, remaining } from "../lib/strategy.js";

const at = (ms: number) => {
  const t = kst(ms);
  return `${t.date} ${t.time} KST`;
};

export default defineTool({
  description: "종베 봇의 현재 상태(모드, 매매 계획, 체결 내역, 보유 수량, 최근 오류)를 조회합니다.",
  inputSchema: z.object({}),
  effect: "read",
  async execute(_input, ctx) {
    const kv = ctx.host.kv;
    const plan = loadPlan();
    const configuredMode = loadMode();
    const s = await loadState(kv, plan, configuredMode);
    const paused = (await kv.get(PAUSE_KEY)) as { at: number; reason: string } | undefined;
    const error = (await kv.get(ERROR_KEY)) as { at: number; message: string } | undefined;
    return {
      now: at(Date.now()),
      configuredMode,
      mode: s.mode,
      phase: s.phase,
      paused: paused ? { at: at(paused.at), reason: paused.reason } : null,
      missingSecrets: missingSecrets(),
      plan,
      rules: {
        entryAt: RULES.entryAt,
        exitUntil: RULES.exitUntil,
        takeProfitRate: RULES.takeProfitRate,
        stopLossRate: RULES.stopLossRate,
      },
      holding: remaining(s),
      exitDate: s.exitDate,
      entryPrice: s.entryPrice,
      takeProfit: s.takeProfit,
      stopLoss: s.stopLoss,
      ocoActive: Boolean(s.oco?.id),
      lastPrice: s.lastQuote ? { price: s.lastQuote.price, seenAt: at(s.lastQuote.seenAt) } : null,
      orders: s.orders.map((o) => ({
        side: o.side,
        reason: o.reason,
        status: o.status,
        quantity: o.quantity,
        filled: o.filled,
        avgPrice: o.avgPrice,
      })),
      events: s.events.map((e) => `${at(e.at)} ${e.text}`),
      lastError: error ? { at: at(error.at), message: error.message } : null,
      egressIps: ((await kv.get(IP_KEY)) as { at: number; total: number; added: string[]; removed: string[] } | undefined) ?? null,
    };
  },
});
