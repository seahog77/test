import { defineAgent } from "@grok/agent-sdk";

export default defineAgent({
  description: "19:50 종베 매수와 다음 날 오전 익절·손절을 토스증권 Open API로 실행합니다.",
  model: {
    id: "grok-4.7",
    params: [
      { id: "reasoning_effort", value: "high" },
      { id: "fast", value: "true" },
    ],
  },
  // The model only reaches the status and pause tools; no shell near the Toss keys.
  tools: [],
  hosting: {
    egressDomains: ["openapi.tossinvest.com", "api.telegram.org", "docs.grok.com"],
    secretNames: [
      "TOSSINVEST_CLIENT_ID",
      "TOSSINVEST_CLIENT_SECRET",
      "TOSSINVEST_ACCOUNT_SEQ",
      "TELEGRAM_BOT_TOKEN",
      "TELEGRAM_CHAT_ID",
      "JONGBAE_LIVE",
      "JONGBAE_PLAN",
    ],
  },
});
