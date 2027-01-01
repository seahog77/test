import { defineSchedule } from "@grok/agent-sdk/schedules";
import { BASELINE_IPS, checkEgressIps } from "../lib/runtime.js";

export default defineSchedule({
  // 08:00 KST every day.
  cron: "0 23 * * *",
  async run({ host }) {
    await checkEgressIps(host.kv, BASELINE_IPS);
  },
});
