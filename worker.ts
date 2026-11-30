// The calls agent on Cloudflare: one run every hour (cron in wrangler.jsonc), state in KV, keys as secrets
// (AGENT_KEY, RUSHR_KEY). MODE "live" buys and posts callouts, "dry" checks and simulates, "off" does nothing.
// No public URL (workers_dev off); read the runs with: wrangler kv key get runs --namespace-id … --remote
import { runOnce, type Store, type State } from "./calls-core";

interface Env {
  CALLS: KVNamespace;
  MODE: string;
  AGENT_KEY?: string;
  RUSHR_KEY?: string;
}

const LOG_KEEP = 200;

function kvStore(kv: KVNamespace): Store {
  const get = async <T,>(k: string, d: T): Promise<T> => ((await kv.get(k, "json")) as T | null) ?? d;
  const put = (k: string, v: unknown) => kv.put(k, JSON.stringify(v));
  return {
    seen: () => get("seen", {} as Record<string, string>),
    saveSeen: (s) => put("seen", s),
    state: () => get<State>("state", { day: "", buysToday: 0, totalWei: "0", bought: [] }),
    saveState: (s) => put("state", s),
    ledger: () => get("ledger", []),
    saveLedger: (l) => put("ledger", l),
    log: async (kind, entry) => put(`log:${kind}`, [...(await get<unknown[]>(`log:${kind}`, [])), entry].slice(-LOG_KEEP)),
  };
}

async function run(env: Env) {
  if (env.MODE !== "live" && env.MODE !== "dry") return;
  // One run at a time: a run can last minutes (buy, then a minute's wait before the callout).
  const lock = await env.CALLS.get("lock");
  if (lock && Date.now() - Number(lock) < 20 * 60_000) return console.log("previous run still going, skipped");
  await env.CALLS.put("lock", String(Date.now()));
  try {
    const summary = await runOnce(kvStore(env.CALLS), { live: env.MODE === "live", nopay: false, agentKey: env.AGENT_KEY, rushrKey: env.RUSHR_KEY });
    const runs = ((await env.CALLS.get("runs", "json")) as unknown[] | null) ?? [];
    await env.CALLS.put("runs", JSON.stringify([...runs, summary].slice(-LOG_KEEP)));
  } catch (e: any) {
    console.error("run failed:", e?.message ?? e);
    const runs = ((await env.CALLS.get("runs", "json")) as unknown[] | null) ?? [];
    await env.CALLS.put("runs", JSON.stringify([...runs, { at: new Date().toISOString(), error: String(e?.message ?? e) }].slice(-LOG_KEEP)));
  } finally {
    await env.CALLS.delete("lock");
  }
}

export default {
  async scheduled(_c: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(run(env));
  },
  async fetch(_req: Request, env: Env) {
    const [runs, live, state] = await Promise.all([env.CALLS.get("runs", "json"), env.CALLS.get("log:live", "json"), env.CALLS.get("state", "json")]);
    return Response.json({ mode: env.MODE, state, lastRuns: ((runs as any[]) ?? []).slice(-10), calls: live ?? [] });
  },
};
