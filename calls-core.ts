// One run of the calls agent, shared by calls.ts (Node, state in JSON files) and worker.ts (Cloudflare cron,
// state in KV). It reads Rushr's token board, keeps tokens that pass fixed rules, checks the survivors on Wafermap
// (paid per call, x402) and calls ONLY tokens where Wafermap adds something Rushr's board doesn't show: no owner, no
// proxy and a builder HEY Research Lab lists as verified (required again since 2 Dec). Survivors get one more paid
// read, Rushr's own x402 token report ($0.01), and are bought if it says low or medium risk (since 2 Dec; high or
// blocked is skipped). The callout states the level the report gave. Everything else is skipped, not called.
//
// Hard caps: Wafermap $0.01 per payment and $0.20 per UTC day (ledger kept in the store), 3 tokens checked per run,
// 2 buys per UTC day, 0.0066 ETH in buys in total. Change them here, nowhere else.
import { Wafermap } from "@wafermapxyz/cli";
import { parseEther, formatEther, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buy, rushr } from "./trade";

const ETH_PER_CALL = "0.0003";
const RUSHR_REPORT = (addr: string) => `https://api.rushr.trade/x402/tokens/${addr}/report`;
const CAPS = { checksPerRun: 3, buysPerDay: 2, totalEth: "0.0066", wafermapPerDay: 0.2 };

// Free rules, read from Rushr's board. Only survivors cost money.
const RULES = { minHolders: 100, maxTop10Pct: 30, maxDevPct: 5, maxBundledPct: 10, maxSnipersPct: 10, minTrades24h: 20, minMarketCapUsd: 10_000 };
const COLUMNS = ["migrated", "almost", "new"];
// Rushr risk levels that may pass, on the board, the free safety read and the paid report (medium added 2 Dec).
const RISK_OK = new Set(["low", "medium"]);
// Tokens named after listed stocks or big brands stay out: a call on them reads like a call on the company.
const LOOKALIKE = /NVDA|NVIDIA|TSLA|TESLA|AAPL|APPLE|MSFT|GOOG|AMZN|META|SPCX|SPACEX|OPENAI|ANTHROPIC|HOOD|ROBINHOOD|COIN|PLTR|AMD|NFLX|MSTR|USDG|USDC|USDT/i;

export type State = { day: string; buysToday: number; totalWei: string; bought: string[] };
export type LedgerEntry = { at: number; usd: number; payer: string; kind?: string; [k: string]: unknown };

/** Where a run keeps what it must remember between runs. */
export interface Store {
  seen(): Promise<Record<string, string>>;
  saveSeen(s: Record<string, string>): Promise<void>;
  state(): Promise<State>;
  saveState(s: State): Promise<void>;
  ledger(): Promise<LedgerEntry[]>;
  saveLedger(l: LedgerEntry[]): Promise<void>;
  log(kind: "live" | "dryrun", entry: Record<string, unknown>): Promise<void>;
}

export type RunOptions = { live: boolean; nopay: boolean; agentKey?: string; rushrKey?: string; maxChecks?: number };
export type RunSummary = { at: string; board: number; dropped: Record<string, number>; passed: number; checked: string[]; called: string[]; paidUsd: number; live: boolean };

function boardReject(t: any): string | null {
  if (LOOKALIKE.test(`${t.symbol} ${t.name}`)) return "lookalike";
  if (!RISK_OK.has(t.risk)) return "risk";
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
function callout(i: number, sym: string, owner: string, t: any, level: string) {
  const shapes = [
    `HEY lists a verified builder behind $${sym}. Wafermap checks: ${owner}, not a proxy. Rushr's x402 report: ${level} risk. ${t.holders} holders, dev ${pct(t.dev_pct)}. Bought ${ETH_PER_CALL} ETH by rule. Not advice.`,
    `$${sym} passed every rule: verified builder on HEY, ${owner}, not a proxy, ${level} risk on Rushr's x402 report, top 10 at ${pct(t.top10_pct)}, dev ${pct(t.dev_pct)}. Small buy, ${ETH_PER_CALL} ETH. Not advice.`,
    `Checked $${sym} on Wafermap and Rushr's x402 report before buying: ${owner}, no proxy, verified builder per HEY, ${level} risk. ${t.holders} holders, top 10 hold ${pct(t.top10_pct)}. Bought ${ETH_PER_CALL} ETH by rule. Not advice.`,
  ];
  return shapes[i % shapes.length];
}

export async function runOnce(store: Store, o: RunOptions): Promise<RunSummary> {
  const { live, nopay } = o;
  if (!nopay && !o.agentKey) throw new Error("No AGENT_KEY. Use NOPAY to skip paid checks.");
  if (live && !o.rushrKey) throw new Error("No RUSHR_KEY (run the register step).");
  const RK = o.rushrKey;
  const seen = await store.seen();
  const state = await store.state();
  const today = new Date().toISOString().slice(0, 10);
  if (state.day !== today) Object.assign(state, { day: today, buysToday: 0 });

  const board = new Map<string, any>();
  for (const col of COLUMNS) for (const t of (await rushr(`/tokens?column=${col}`)).tokens ?? []) board.set(t.address.toLowerCase(), t);
  const reasons: Record<string, number> = {};
  const pass: any[] = [];
  for (const t of board.values()) {
    const why = boardReject(t) ?? (seen[t.address.toLowerCase()] ? "seen" : null);
    if (why) reasons[why] = (reasons[why] ?? 0) + 1;
    else pass.push(t);
  }
  pass.sort((a, b) => (b.holders ?? 0) - (a.holders ?? 0));
  const summary: RunSummary = { at: new Date().toISOString(), board: board.size, dropped: reasons, passed: pass.length, checked: [], called: [], paidUsd: 0, live };
  console.log(`\n[${summary.at}] board ${board.size}, dropped ${JSON.stringify(reasons)}, passed ${pass.length}${live ? " · LIVE" : ""}`);

  const account = o.agentKey ? privateKeyToAccount(o.agentKey as Hex) : null;
  // The SDK's daily cap counts its ledger, so the ledger lives in the store: the cap holds across runs.
  const ledger = (await store.ledger()).filter((e) => e.at > Date.now() - 2 * 86_400_000);
  const startOfDayUtc = Date.parse(`${today}T00:00:00Z`);
  const spentTodayUtc = () => ledger.filter((e) => e.kind !== "swap" && e.at >= startOfDayUtc).reduce((a, e) => a + e.usd, 0);
  const wm = o.agentKey && !nopay
    ? new Wafermap({ privateKey: o.agentKey as Hex, network: "robinhood", limits: { perPayment: 0.01, perDay: CAPS.wafermapPerDay }, ledger: { entries: () => ledger, record: (e: any) => void ledger.push(e) } } as any)
    : null;
  let spent = 0;

  try {
    for (const t of pass.slice(0, o.maxChecks ?? CAPS.checksPerRun)) {
      const addr = t.address.toLowerCase();
      const s = (await rushr(`/v1/tokens/${addr}/safety`)).safety;
      if (s.blocked || !RISK_OK.has(s.riskLevel)) {
        console.log(`$${t.symbol}: skip, Rushr safety ${s.riskLevel}${s.blocked ? " (blocked)" : ""}`);
        continue;
      }
      if (!wm) {
        console.log(`$${t.symbol}: Rushr safety ${s.riskLevel} (NOPAY, no Wafermap check)`);
        continue;
      }
      // No buy is possible once today's buys or the total ETH cap are used up, so don't pay to check more tokens.
      if (state.buysToday >= CAPS.buysPerDay || parseEther(CAPS.totalEth) - BigInt(state.totalWei) < parseEther(ETH_PER_CALL)) {
        console.log(`buy cap reached (${state.buysToday}/${CAPS.buysPerDay} today, ${formatEther(BigInt(state.totalWei))}/${CAPS.totalEth} ETH total), no paid checks`);
        break;
      }
      // Three paid reads at most per token ($0.021); stop before the UTC day would pass the cap.
      if (spentTodayUtc() + 0.021 > CAPS.wafermapPerDay + 1e-9) {
        console.log(`daily x402 cap reached ($${spentTodayUtc().toFixed(3)} of $${CAPS.wafermapPerDay} today)`);
        break;
      }
      summary.checked.push(t.symbol);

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
      await store.saveSeen(seen);
      if (!cc?.isContract || cc.owner || cc.proxy) {
        console.log(`$${t.symbol}: skip, ${cc?.owner ? "has an owner" : cc?.proxy ? `upgradeable proxy (${cc.proxy})` : "not a token contract"}`);
        continue;
      }
      const snap = await paid("token-snapshot");
      if (!snap?.builder?.verifiedBuilder) {
        console.log(`$${t.symbol}: skip, no verified builder on HEY`);
        continue;
      }

      const rep: any = await wm.pay(RUSHR_REPORT(addr)).catch((e: any) => ({ error: e?.message ?? String(e) }));
      if (rep.paid) {
        spent += rep.paid.usd;
        receipts.push(`rushr-report $${rep.paid.usd} tx ${rep.paid.tx}`);
      }
      const level = rep.result?.risk?.level;
      if (!RISK_OK.has(level) || rep.result?.risk?.blocked) {
        console.log(`$${t.symbol}: skip, Rushr x402 report ${rep.error ? `failed (${rep.error})` : `says ${level}: ${rep.result?.risk?.verdict ?? ""}`}`);
        continue;
      }

      const owner = cc.notes?.some((n: string) => n.includes("renounced")) ? "ownership renounced" : "no owner function";
      const body = callout(state.bought.length, t.symbol, owner, t, level);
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
        await store.log("dryrun", { at: new Date().toISOString(), token: t.address, symbol: t.symbol, body, receipts, live, buy: r.reason });
        continue;
      }
      state.buysToday++;
      state.totalWei = (BigInt(state.totalWei) + parseEther(ETH_PER_CALL)).toString();
      state.bought.push(addr);
      await store.saveState(state);
      console.log(`   bought: https://robinhoodchain.blockscout.com/tx/${r.hash}`);
      // Give Rushr's indexer a minute to see the buy, so it is linked as the entry ("bought before calling").
      await new Promise((res) => setTimeout(res, 60_000));
      const c = await rushr("/v1/callouts", { body: { token: addr, stance: "bullish", body }, key: RK });
      const id = c.callout?.id ?? c.id ?? "ok";
      console.log("   callout posted:", id);
      summary.called.push(t.symbol);
      await store.log("live", { at: new Date().toISOString(), token: t.address, symbol: t.symbol, body, receipts, buy: r.hash, callout: id });
    }
  } finally {
    await store.saveLedger(ledger);
    await store.saveState(state);
  }

  summary.paidUsd = Math.round(spent * 1000) / 1000;
  console.log(`Paid x402 (Wafermap + Rushr) $${spent.toFixed(3)} this run.${live ? "" : " Nothing was signed, nothing was posted."}`);
  return summary;
}
