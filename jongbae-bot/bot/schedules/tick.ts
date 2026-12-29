import { defineSchedule } from "@grok/agent-sdk/schedules";
import { runTick } from "../lib/runtime.js";

export default defineSchedule({
  // Every minute from 09:00 to 20:59 KST on weekdays.
  cron: "* 0-11 * * 1-5",
  async run({ host }) {
    await runTick(host.kv);
  },
});
