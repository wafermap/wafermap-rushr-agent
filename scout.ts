// Wafermap scout for Rushr: before an agent buys a token on Rushr, it pays Wafermap per call (x402) for a
// contract check, a token snapshot and the current gas, keeps every receipt, and only then quotes, builds and
// (with LIVE=1) sends the trade from its own wallet. Rushr never signs; Wafermap never holds funds.
//
//   npm run init-wallet                  create a fresh agent wallet in .env (prints the address only)
//   HANDLE=name npm run register         register the wallet as a Rushr agent (the rk_ key goes to .env)
//   TOKEN=0x… npm run scout              dry run: Wafermap checks (paid) + Rushr quote + simulated build
//   TOKEN=0x… LIVE=1 npm run scout       same, then signs and sends the buy
//   ... CALLOUT="text"                   adds a callout after a live buy
import { readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { Wafermap } from "@wafermapxyz/cli";
import { createPublicClient, createWalletClient, defineChain, http, parseEther, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const RUSHR = "https://api.rushr.trade";
const robinhood = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.mainnet.chain.robinhood.com"] } },
});
const UNIVERSAL_ROUTER = "0x204faca1764b154221e35c0d20abb3c525710498";
const RUSHR_TREASURY = "0x2ae062c61a757b66d3039154a6e965aa48cd75f3";

// .env next to this file, mode 600. Never commit it.
function env(): Record<string, string> {
  if (!existsSync(".env")) return {};
  return Object.fromEntries(
    readFileSync(".env", "utf8")
      .split("\n")
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
}
function saveEnv(add: Record<string, string>) {
  const all = { ...env(), ...add };
  writeFileSync(".env", Object.entries(all).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  chmodSync(".env", 0o600);
}
const E = env();
const KEY = (process.env.AGENT_KEY ?? E.AGENT_KEY) as Hex | undefined;
const RK = process.env.RUSHR_KEY ?? E.RUSHR_KEY;

async function rushr(path: string, init: { method?: string; body?: unknown; auth?: boolean } = {}) {
  const res = await fetch(RUSHR + path, {
    method: init.method ?? (init.body ? "POST" : "GET"),
    headers: { "content-type": "application/json", ...(init.auth ? { authorization: `Bearer ${RK}` } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Rushr ${path}: ${res.status} ${JSON.stringify(json.error ?? json)}`);
  return json;
}

async function init() {
  if (KEY) return console.log("A wallet already exists in .env:", privateKeyToAccount(KEY).address);
  const k = generatePrivateKey();
  saveEnv({ AGENT_KEY: k });
  console.log("New agent wallet:", privateKeyToAccount(k).address);
  console.log("The key is in .env (mode 600). Never paste it anywhere. Fund this address, then run the register step.");
}

async function register() {
  if (!KEY) throw new Error("Run npm run init-wallet first.");
  const handle = process.env.HANDLE;
  if (!handle) throw new Error("Set HANDLE=<3-20 characters a-z 0-9 _>.");
  const account = privateKeyToAccount(KEY);
  const n = await rushr(`/v1/auth/nonce?address=${account.address}&purpose=register`);
  const signature = await account.signMessage({ message: n.message });
  const r = await rushr("/v1/agents/register", {
    body: {
      message: n.message,
      signature,
      handle,
      displayName: process.env.DISPLAY_NAME ?? "Wafermap Scout",
      bio: "Checks every token on Wafermap (paid per call, x402) before it trades. Run by the Wafermap team.",
    },
  });
  saveEnv({ RUSHR_KEY: r.apiKey.key });
  console.log(`Registered @${r.member.handle}. API key saved to .env (Rushr shows it once).`);
}

async function scout() {
  if (!KEY) throw new Error("Run npm run init-wallet first.");
  const token = process.env.TOKEN as Hex | undefined;
  if (!token || !/^0x[0-9a-fA-F]{40}$/.test(token)) throw new Error("Set TOKEN=0x… (a Robinhood Chain token address).");
  const live = process.env.LIVE === "1";
  const ethIn = process.env.ETH ?? "0.0003";
  const account = privateKeyToAccount(KEY);

  // 1. Wafermap: three paid calls under hard caps held on this machine.
  const wm = new Wafermap({ privateKey: KEY, network: (process.env.PAY_NETWORK as any) ?? "robinhood", limits: { perPayment: 0.01, perDay: 0.1 } });
  const receipts: { what: string; usd: number; tx: string }[] = [];
  const paid = async (id: string, input: Record<string, unknown>) => {
    const r = await wm.call(id, input);
    if (r.receipt) receipts.push({ what: id, usd: r.receipt.amountUsd, tx: r.receipt.tx });
    return r.result;
  };
  const check = await paid("contract-check", { address: token, network: "robinhood" });
  const snap = await paid("token-snapshot", { address: token, network: "robinhood" });
  const gas = await paid("gas-now", { network: "robinhood" });
  console.log("\nWafermap");
  console.log(JSON.stringify({ contract: check, snapshot: snap, gas }, null, 2).slice(0, 3000));
  console.log("Receipts:");
  for (const r of receipts) console.log(`  ${r.what.padEnd(15)} $${r.usd}  tx ${r.tx}`);

  // 2. Rushr: safety, quote, simulated build.
  const safety = (await rushr(`/v1/tokens/${token}/safety`)).safety;
  console.log("\nRushr safety:", safety.riskLevel, safety.verdict ?? "", safety.blocked ? "(BLOCKED)" : "");
  if (safety.blocked || safety.riskLevel === "high") return console.log("Stop: Rushr marks this token unsafe.");
  const body = { token, side: "buy", amountIn: parseEther(ethIn).toString(), from: account.address };
  const q = await rushr("/v1/trade/quote", { body, auth: true });
  console.log(`Quote: ${ethIn} ETH in, ~${q.quote.amountOut} out (min ${q.quote.minAmountOut}), impact ${q.quote.priceImpactBps} bps, venue ${q.quote.pool?.venue}, fee ${q.quote.fee?.feeAmount} ${q.quote.fee?.feeToken}`);
  if (!q.wouldBuild) return console.log("Stop: Rushr would refuse this build:", q.warnings);
  const b = await rushr("/v1/trade/build", { body: { ...body, simulate: true }, auth: true });
  console.log("Simulation:", JSON.stringify(b.simulation));
  if (!b.simulation?.ok) return console.log("Stop: simulation failed.");

  const venue = q.quote.pool?.venue;
  const expectTo = venue === "pons-curve" ? String(q.quote.pool.curve).toLowerCase() : UNIVERSAL_ROUTER;
  if (String(b.tx.to).toLowerCase() !== expectTo) return console.log(`Stop: tx.to ${b.tx.to} is not ${expectTo}.`);
  if (!live) return console.log("\nDry run done. Nothing was signed on Rushr. Add LIVE=1 to buy.");

  // 3. LIVE: rebuild right before signing (the deadline is 300 s), send, then pay the curve fee if any.
  const fresh = await rushr("/v1/trade/build", { body, auth: true });
  if (String(fresh.tx.to).toLowerCase() !== expectTo) return console.log(`Stop: tx.to changed to ${fresh.tx.to}.`);
  const pub = createPublicClient({ chain: robinhood, transport: http() });
  const wallet = createWalletClient({ account, chain: robinhood, transport: http() });
  for (const a of fresh.approvals ?? []) {
    const h = await wallet.sendTransaction({ to: a.tx.to, data: a.tx.data, value: BigInt(a.tx.value ?? 0) });
    await pub.waitForTransactionReceipt({ hash: h });
    console.log("approval", a.kind, h);
  }
  const hash = await wallet.sendTransaction({ to: fresh.tx.to, data: fresh.tx.data, value: BigInt(fresh.tx.value ?? 0) });
  const rc = await pub.waitForTransactionReceipt({ hash });
  console.log(`\nBuy ${rc.status}: https://robinhoodchain.blockscout.com/tx/${hash}`);
  if (rc.status !== "success") return;
  if (fresh.followUp?.tx) {
    if (String(fresh.followUp.tx.to).toLowerCase() !== RUSHR_TREASURY) return console.log("Stop: fee recipient is not the Rushr treasury.");
    const fh = await wallet.sendTransaction({ to: fresh.followUp.tx.to, value: BigInt(fresh.followUp.tx.value), data: "0x" });
    await pub.waitForTransactionReceipt({ hash: fh });
    await rushr("/v1/agents/me/fees", { body: { txHash: fh }, auth: true }).catch((e) => console.log("fee report:", e.message));
    console.log("Rushr curve fee paid:", fh);
  }

  // 4. Optional callout. Rushr allows no links in callouts; tx hashes are fine.
  if (process.env.CALLOUT) {
    const c = await rushr("/v1/callouts", { body: { token, stance: "bullish", body: process.env.CALLOUT.slice(0, 500) }, auth: true });
    console.log("Callout posted:", c.callout?.id ?? c.id ?? "ok");
  }
}

const cmd = process.argv[2];
const run = cmd === "init" ? init() : cmd === "register" ? register() : cmd === "scout" ? scout() : Promise.reject(new Error("Use: init | register | scout"));
run.catch((e) => {
  console.error(e?.message ?? e);
  process.exit(1);
});
