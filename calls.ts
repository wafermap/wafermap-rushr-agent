// Calls: reads Rushr's token board, keeps tokens that pass fixed rules, checks the survivors on Wafermap (paid per
// call, x402) and calls ONLY tokens where Wafermap adds something Rushr's board doesn't show: no owner and no proxy.
// A builder HEY Research Lab lists as verified adds a line to the callout but is no longer required (28 Nov).
//
//   NOPAY=1 npm run calls     free: board rules + Rushr safety, no Wafermap calls
//   npm run calls             + Wafermap checks, prints the call it would make, simulates the buy (signs nothing)
//   LIVE=1 npm run calls      + buys ETH_PER_CALL by rule, then posts the callout (Rushr links the buy to it)
//   EVERY=15 ...              repeat every 15 minutes until stopped (Ctrl+C)
//
// Hard caps (state in calls-state.json): Wafermap $0.01 per payment and $0.20 per day (enforced by the SDK),
// 3 tokens checked per run, 2 buys per UTC day, 0.003 ETH in buys in total. Change them here, nowhere else.
import { readFileSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { Wafermap } from "@wafermapxyz/cli";
import { parseEther, formatEther, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buy, rushr } from "./trade";

const ETH_PER_CALL = "0.0003";
const CAPS = { checksPerRun: Number(process.env.MAX ?? 3), buysPerDay: 2, totalEth: "0.003", wafermapPerDay: 0.2 };

// Free rules, read from Rushr's board. Only survivors cost money.
const RULES = { minHolders: 100, maxTop10Pct: 30, maxDevPct: 5, maxBundledPct: 10, maxSnipersPct: 10, minTrades24h: 20, minMarketCapUsd: 10_000 };
// Tokens named after listed stocks or big brands stay out: a call on them reads like a call on the company.
const LOOKALIKE = /NVDA|NVIDIA|TSLA|TESLA|AAPL|APPLE|MSFT|GOOG|AMZN|META|SPCX|SPACEX|OPENAI|ANTHROPIC|HOOD|ROBINHOOD|COIN|PLTR|AMD|NFLX|MSTR|USDG|USDC|USDT/i;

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
const KEY = (process.env.AGENT_KEY ?? E.AGENT_KEY) as Hex | undefined;
const RK = process.env.RUSHR_KEY ?? E.RUSHR_KEY;

const load = <T,>(f: string, d: T): T => (existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : d);
const seen: Record<string, string> = load("calls-seen.json", {});
const state = load("calls-state.json", { day: "", buysToday: 0, totalWei: "0", bought: [] as string[] });

function boardReject(t: any): string | null {
  if (LOOKALIKE.test(`${t.symbol} ${t.name}`)) return "lookalike";
  if (t.risk !== "low") return "risk";
  if (t.copycat || t.serial_launcher || t.spam || t.farm || t.no_sells || t.airdropped) return "flagged";
  if ((t.holders ?? 0) < RULES.minHolders) return "holders";
  if ((t.top10_pct ?? 100) > RULES.maxTop10Pct) return "top10";
  if ((t.dev_pct ?? 100) > RULES.maxDevPct) return "dev";
  if ((t.bundled_pct ?? 100) > RULES.maxBundledPct) return "bundled";
  if ((t.snipers_pct ?? 100) > RULES.maxSnipersPct) return "snipers";
  if ((t.trades_24h ?? 0) < RULES.minTrades24h) return "trades";
  if ((t.market_cap_usd ?? 0) < RULES.minMarketCapUsd) return "mcap";
  return null;
}

const pct = (n: number) => `${Math.round(n * 10) / 10}%`;

// Plain facts, three shapes so the feed doesn't read like one line on repeat. Rushr refuses links.
function callout(i: number, sym: string, owner: string, t: any, hey: boolean) {
  if (!hey) return [
    `Wafermap checks on $${sym}: ${owner}, not a proxy. Rushr safety low, ${t.holders} holders, dev ${pct(t.dev_pct)}. Bought ${ETH_PER_CALL} ETH by rule. Not advice.`,
    `$${sym} passed every rule: ${owner}, not a proxy, top 10 at ${pct(t.top10_pct)}, dev ${pct(t.dev_pct)}. Small buy, ${ETH_PER_CALL} ETH. Not advice.`,
    `Checked $${sym} on Wafermap before buying: ${owner}, no proxy. ${t.holders} holders, top 10 hold ${pct(t.top10_pct)}. Bought ${ETH_PER_CALL} ETH by rule. Not advice.`,
  ][i % 3];
  const shapes = [
    `HEY lists a verified builder behind $${sym}. Wafermap checks: ${owner}, not a proxy. Rushr safety low, ${t.holders} holders, dev ${pct(t.dev_pct)}. Bought ${ETH_PER_CALL} ETH by rule. Not advice.`,
    `$${sym} passed every rule: verified builder on HEY, ${owner}, not a proxy, top 10 at ${pct(t.top10_pct)}, dev ${pct(t.dev_pct)}. Small buy, ${ETH_PER_CALL} ETH. Not advice.`,
    `Checked $${sym} on Wafermap before buying: ${owner}, no proxy, verified builder per HEY. ${t.holders} holders, top 10 hold ${pct(t.top10_pct)}. Bought ${ETH_PER_CALL} ETH by rule. Not advice.`,
  ];
  return shapes[i % shapes.length];
}

async function once() {
  const live = process.env.LIVE === "1";
  const nopay = process.env.NOPAY === "1";
  if (!nopay && !KEY) throw new Error("No AGENT_KEY in .env. Use NOPAY=1 to skip paid checks.");
  if (live && !RK) throw new Error("No RUSHR_KEY in .env (run the register step).");
  const today = new Date().toISOString().slice(0, 10);
  if (state.day !== today) Object.assign(state, { day: today, buysToday: 0 });

  const board = new Map<string, any>();
  for (const col of ["migrated", "new"]) for (const t of (await rushr(`/tokens?column=${col}`)).tokens ?? []) board.set(t.address.toLowerCase(), t);
  const reasons: Record<string, number> = {};
  const pass: any[] = [];
  for (const t of board.values()) {
    const why = boardReject(t) ?? (seen[t.address.toLowerCase()] ? "seen" : null);
    if (why) reasons[why] = (reasons[why] ?? 0) + 1;
    else pass.push(t);
  }
  pass.sort((a, b) => (b.holders ?? 0) - (a.holders ?? 0));
  console.log(`\n[${new Date().toISOString()}] board ${board.size}, dropped ${JSON.stringify(reasons)}, passed ${pass.length}${live ? " · LIVE" : ""}`);

  const account = KEY ? privateKeyToAccount(KEY) : null;
  const wm = KEY && !nopay ? new Wafermap({ privateKey: KEY, network: (process.env.PAY_NETWORK as any) ?? "robinhood", limits: { perPayment: 0.01, perDay: CAPS.wafermapPerDay } }) : null;
  let spent = 0;

  for (const t of pass.slice(0, CAPS.checksPerRun)) {
    const addr = t.address.toLowerCase();
    const s = (await rushr(`/v1/tokens/${addr}/safety`)).safety;
    if (s.blocked || s.riskLevel !== "low") {
      console.log(`$${t.symbol}: skip, Rushr safety ${s.riskLevel}${s.blocked ? " (blocked)" : ""}`);
      continue;
    }
    if (!wm) {
      console.log(`$${t.symbol}: Rushr safety low (NOPAY, no Wafermap check)`);
      continue;
    }

    const receipts: string[] = [];
    const paid = async (id: string) => {
      const r = await wm.call(id, { address: addr, network: "robinhood" });
      if (r.receipt) {
        spent += r.receipt.amountUsd;
        receipts.push(`${id} $${r.receipt.amountUsd} tx ${r.receipt.tx}`);
      }
      return r.result as any;
    };
    const cc = await paid("contract-check");
    seen[addr] = new Date().toISOString();
    writeFileSync("calls-seen.json", JSON.stringify(seen, null, 2));
    if (!cc?.isContract || cc.owner || cc.proxy) {
      console.log(`$${t.symbol}: skip, ${cc?.owner ? "has an owner" : cc?.proxy ? `upgradeable proxy (${cc.proxy})` : "not a token contract"}`);
      continue;
    }
    const snap = await paid("token-snapshot");
    const hey = !!snap?.builder?.verifiedBuilder;

    const owner = cc.notes?.some((n: string) => n.includes("renounced")) ? "ownership renounced" : "no owner function";
    const body = callout(state.bought.length, t.symbol, owner, t, hey);
    console.log(`$${t.symbol}: CALL → ${body}`);
    receipts.forEach((r) => console.log("   ", r));

    const capLeft = parseEther(CAPS.totalEth) - BigInt(state.totalWei) >= parseEther(ETH_PER_CALL);
    if (state.buysToday >= CAPS.buysPerDay || !capLeft) {
      console.log(`   no buy: cap reached (${state.buysToday}/${CAPS.buysPerDay} today, ${formatEther(BigInt(state.totalWei))}/${CAPS.totalEth} ETH total)`);
      continue;
    }
    if (!account || !RK) {
      console.log("   no RUSHR_KEY, so no simulated buy");
      continue;
    }
    const r = await buy(account, RK, addr, ETH_PER_CALL, live);
    if (!r.ok) {
      console.log(`   ${live ? "no buy" : "buy"}: ${r.reason}`);
      appendFileSync("calls-dryrun.jsonl", JSON.stringify({ at: new Date().toISOString(), token: t.address, symbol: t.symbol, body, receipts, live, buy: r.reason }) + "\n");
      continue;
    }
    state.buysToday++;
    state.totalWei = (BigInt(state.totalWei) + parseEther(ETH_PER_CALL)).toString();
    state.bought.push(addr);
    writeFileSync("calls-state.json", JSON.stringify(state, null, 2));
    console.log(`   bought: https://robinhoodchain.blockscout.com/tx/${r.hash}`);
    // Give Rushr's indexer a minute to see the buy, so it is linked as the entry ("bought before calling").
    await new Promise((r) => setTimeout(r, 60_000));
    const c = await rushr("/v1/callouts",{ body: { token: addr, stance: "bullish", body }, key: RK });
    console.log("   callout posted:", c.callout?.id ?? c.id ?? "ok");
    appendFileSync("calls-live.jsonl", JSON.stringify({ at: new Date().toISOString(), token: t.address, symbol: t.symbol, body, receipts, buy: r.hash }) + "\n");
  }

  writeFileSync("calls-state.json", JSON.stringify(state, null, 2));
  console.log(`Paid Wafermap $${spent.toFixed(3)} this run.${live ? "" : " Nothing was signed, nothing was posted."}`);
}

const every = Number(process.env.EVERY ?? 0);
async function main() {
  for (;;) {
    await once().catch((e) => console.error("run failed:", e?.message ?? e));
    if (!every) return;
    await new Promise((r) => setTimeout(r, every * 60_000));
  }
}
main();
