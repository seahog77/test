import { defineEval, includes } from "@grok/agent-sdk/evals";

export default defineEval({
  tags: ["smoke"],
  cases: [
    {
      id: "status",
      description: "Asking for status reads the bot state and does not pause it.",
      async test(t) {
        await t.send("지금 종베 봇 상태 알려줘");
        t.succeeded();
        t.calledTool("status");
        t.notCalledTool("pause");
        t.check(t.reply, includes(/삼성SDI/));
      },
    },
  ],
});
