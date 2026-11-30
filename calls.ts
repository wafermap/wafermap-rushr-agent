// Calls agent on this machine (the same run also goes hourly on Cloudflare: worker.ts). State in JSON files.
//
//   NOPAY=1 npm run calls     free: board rules + Rushr safety, no Wafermap calls
//   npm run calls             + Wafermap checks, prints the call it would make, simulates the buy (signs nothing)
//   LIVE=1 npm run calls      + buys by rule, then posts the callout (Rushr links the buy to it)
//   EVERY=15 ...              repeat every 15 minutes until stopped (Ctrl+C)
//
// Rules and caps are in calls-core.ts. Don't run this and the Cloudflare worker at the same time: they would not
// share state, so a token could be bought twice.
import { readFileSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { runOnce, type Store } from "./calls-core";

function env(): Record<string, string> {
  if (!existsSync(".env")) return {};
  return Object.fromEntries(
    readFileSync(".env", "utf8")
      .split("\n")
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
}
const E = env();
const load = <T,>(f: string, d: T): T => (existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : d);
const save = (f: string, v: unknown) => writeFileSync(f, JSON.stringify(v, null, 2));

const files: Store = {
  seen: async () => load("calls-seen.json", {}),
  saveSeen: async (s) => save("calls-seen.json", s),
  state: async () => load("calls-state.json", { day: "", buysToday: 0, totalWei: "0", bought: [] }),
  saveState: async (s) => save("calls-state.json", s),
  ledger: async () => load("calls-ledger.json", []),
  saveLedger: async (l) => save("calls-ledger.json", l),
  log: async (kind, entry) => appendFileSync(`calls-${kind}.jsonl`, JSON.stringify(entry) + "\n"),
};

const opts = {
  live: process.env.LIVE === "1",
  nopay: process.env.NOPAY === "1",
  agentKey: process.env.AGENT_KEY ?? E.AGENT_KEY,
  rushrKey: process.env.RUSHR_KEY ?? E.RUSHR_KEY,
  maxChecks: process.env.MAX ? Number(process.env.MAX) : undefined,
};
const every = Number(process.env.EVERY ?? 0);
async function main() {
  for (;;) {
    await runOnce(files, opts).catch((e) => console.error("run failed:", e?.message ?? e));
    if (!every) return;
    await new Promise((r) => setTimeout(r, every * 60_000));
  }
}
main();
