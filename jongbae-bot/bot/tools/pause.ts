import { defineTool } from "@grok/agent-sdk/tools";
import * as z from "zod/v4";
import { telegram } from "../lib/runtime.js";
import { PAUSE_KEY } from "../lib/strategy.js";

export default defineTool({
  description:
    "종베 봇의 자동 매매를 멈추거나(paused=true) 다시 시작합니다(paused=false). 멈춘 동안 봇은 새 매매를 하지 않습니다. 진행 중이던 매수는 1분 안에 취소하고, 그때까지 체결된 수량에는 조건주문을 겁니다. 남은 보유분에는 토스 조건주문을 유지합니다.",
  inputSchema: z.object({
    paused: z.boolean(),
    reason: z.string().max(200).default(""),
  }),
  effect: "idempotent",
  needsApproval: ({ paused }) => !paused,
  async execute({ paused, reason }, ctx) {
    if (paused) await ctx.host.kv.put(PAUSE_KEY, { at: Date.now(), reason });
    else await ctx.host.kv.delete(PAUSE_KEY);
    await telegram(paused ? `[종베] 자동 매매를 멈췄습니다. ${reason}` : "[종베] 자동 매매를 다시 시작합니다.");
    return { paused, ocoRemains: paused };
  },
});
