import type { HostKvApi } from "@grok/agent-sdk/kv";
import { PaperBroker, TossBroker, TossError } from "./broker.js";
import { loadMode, loadPlan, missingSecrets, type Mode } from "./config.js";
import { tick } from "./strategy.js";

export const EGRESS_FEED = "https://docs.grok.com/build/agents-window/agent-sdk/egress-ips.json";
const ALERT_KEY = "jongbae:last-alert";
export const ERROR_KEY = "jongbae:last-error";
export const IP_KEY = "jongbae:egress-ips";

export async function telegram(text: string, env: NodeJS.ProcessEnv = process.env, f: typeof fetch = fetch) {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = env.TELEGRAM_CHAT_ID?.trim();
  console.log(text);
  if (!token || !chatId) return;
  try {
    const res = await f(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) console.error(`telegram failed: ${res.status}`);
  } catch {
    // A failed alert must not interrupt order handling.
    console.error("telegram failed: network");
  }
}

export async function alert(kv: HostKvApi, err: unknown, notify = telegram, now = Date.now()) {
  const message = err instanceof Error ? err.message : String(err);
  await kv.put(ERROR_KEY, { at: now, message });
  const last = (await kv.get(ALERT_KEY)) as { at: number; kind: string } | undefined;
  const blocked = err instanceof TossError && err.blocked;
  const kind = err instanceof TossError ? `${err.status}:${err.code}` : message.slice(0, 60);
  if (last?.kind === kind && now - last.at < 10 * 60_000) return;
  await kv.put(ALERT_KEY, { at: now, kind });
  await notify(
    blocked
      ? `[종베] 토스증권 API가 403으로 차단했습니다. WTS 설정 > Open API > 허용 IP를 확인하세요.\n${message}`
      : `[종베] 오류: ${message}`,
  );
}

export async function runTick(kv: HostKvApi, env: NodeJS.ProcessEnv = process.env, notify = telegram) {
  const missing = missingSecrets(env).filter((n) => n.startsWith("TOSS"));
  if (missing.length) {
    const last = (await kv.get(ALERT_KEY)) as { at: number; kind: string } | undefined;
    if (last?.kind === "missing" && Date.now() - last.at < 12 * 3_600_000) return;
    await kv.put(ALERT_KEY, { at: Date.now(), kind: "missing" });
    await notify(`[종베] 시크릿이 없어 대기 중입니다: ${missing.join(", ")}`);
    return;
  }
  try {
    const live = new TossBroker({
      clientId: env.TOSSINVEST_CLIENT_ID!.trim(),
      clientSecret: env.TOSSINVEST_CLIENT_SECRET!.trim(),
      accountSeq: env.TOSSINVEST_ACCOUNT_SEQ?.trim(),
      kv,
    });
    const paper = new PaperBroker(live, kv);
    await tick({
      kv,
      plan: loadPlan(env),
      mode: loadMode(env),
      brokerFor: (mode: Mode) => (mode === "live" ? live : paper),
      notify,
    });
  } catch (err) {
    await alert(kv, err, notify);
  }
}

export async function checkEgressIps(
  kv: HostKvApi,
  baseline: readonly string[],
  notify = telegram,
  f: typeof fetch = fetch,
) {
  let ips: string[];
  try {
    const res = await f(EGRESS_FEED, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`IP 목록 조회 실패 ${res.status}`);
    const feed = (await res.json()) as { agentSdk: Record<string, string[]> };
    ips = Object.values(feed.agentSdk).flat().map((c) => c.replace(/\/32$/, ""));
    if (!ips.length) throw new Error("IP 목록이 비어 있습니다");
  } catch (err) {
    return alert(kv, err, notify);
  }
  const added = ips.filter((ip) => !baseline.includes(ip));
  const removed = baseline.filter((ip) => !ips.includes(ip));
  const prev = (await kv.get(IP_KEY)) as { added: string[] } | undefined;
  const fresh = added.filter((ip) => !prev?.added.includes(ip));
  await kv.put(IP_KEY, { at: Date.now(), total: ips.length, added, removed });
  if (fresh.length) {
    await notify(`[종베] 클라우드 발신 IP가 새로 생겼습니다. 토스 WTS 허용 IP에 추가하세요.\n${added.join("\n")}`);
  }
}

/** Same list as allowed-ips.txt, the addresses registered in Toss WTS. */
export const BASELINE_IPS: readonly string[] = [
  "3.16.189.94", "3.17.242.187", "3.20.38.220", "3.20.195.165",
  "3.128.183.220", "3.133.231.50", "3.134.175.39", "3.135.49.28",
  "3.135.126.75", "3.139.134.201", "3.143.91.168", "3.149.70.191",
  "13.59.75.156", "13.185.121.184", "16.59.186.91", "18.116.135.113",
  "18.118.175.191", "18.119.239.246", "18.188.208.203", "18.225.190.223",
  "52.15.156.7", "77.112.46.98", "77.114.51.221", "77.114.58.118",
  "16.148.148.77", "32.185.202.109", "32.186.35.143", "32.186.43.144",
  "32.187.66.190", "32.187.75.218", "32.187.200.217", "32.187.238.95",
  "32.188.94.160", "32.189.31.38", "34.210.62.129", "34.213.130.46",
  "35.160.32.86", "35.163.41.73", "35.167.86.95", "44.225.87.85",
  "44.233.119.59", "44.236.196.195", "44.237.143.9", "44.238.149.165",
  "44.240.73.171", "44.240.139.240", "44.246.167.42", "44.253.83.167",
  "44.254.23.169", "52.10.226.47", "52.37.158.240", "54.68.37.51",
  "54.186.100.209", "54.190.34.100", "54.244.119.40", "100.23.113.90"
];
