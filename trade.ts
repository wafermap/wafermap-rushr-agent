// One Rushr buy from the agent's own wallet: quote, simulated build, tx.to check, fresh build, approvals, send,
// then the curve fee (only to Rushr's treasury). Shared by scout.ts and calls.ts.
import { createPublicClient, createWalletClient, defineChain, fallback, http, parseEther, type Hex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";

export const RUSHR = "https://api.rushr.trade";
export const robinhood = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["https://robinhood.drpc.org", "https://rpc.mainnet.chain.robinhood.com"] } },
});
// The official RPC is unreachable from some networks, so a public mirror goes first.
const rpc = fallback(robinhood.rpcUrls.default.http.map((u) => http(u)));
const UNIVERSAL_ROUTER = "0x204faca1764b154221e35c0d20abb3c525710498";
const RUSHR_TREASURY = "0x2ae062c61a757b66d3039154a6e965aa48cd75f3";

export async function rushr(path: string, init: { method?: string; body?: unknown; key?: string } = {}) {
  const res = await fetch(RUSHR + path, {
    method: init.method ?? (init.body ? "POST" : "GET"),
    headers: { "content-type": "application/json", ...(init.key ? { authorization: `Bearer ${init.key}` } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Rushr ${path}: ${res.status} ${JSON.stringify(json.error ?? json)}`);
  return json;
}

export type BuyResult = { ok: false; reason: string } | { ok: true; hash: Hex; quote: any; simulation?: any };

// live=false stops after the simulated build; nothing is signed.
export async function buy(account: PrivateKeyAccount, rk: string, token: string, ethIn: string, live: boolean): Promise<BuyResult> {
  const body = { token, side: "buy", amountIn: parseEther(ethIn).toString(), from: account.address };
  const q = await rushr("/v1/trade/quote", { body, key: rk });
  if (!q.wouldBuild) return { ok: false, reason: `Rushr would refuse the build: ${JSON.stringify(q.warnings)}` };
  const b = await rushr("/v1/trade/build", { body: { ...body, simulate: true }, key: rk });
  if (!b.simulation?.ok) return { ok: false, reason: "simulation failed" };
  const venue = q.quote.pool?.venue;
  const expectTo = venue === "pons-curve" ? String(q.quote.pool.curve).toLowerCase() : UNIVERSAL_ROUTER;
  if (String(b.tx.to).toLowerCase() !== expectTo) return { ok: false, reason: `tx.to ${b.tx.to} is not ${expectTo}` };
  if (!live) return { ok: false, reason: "dry run (simulation ok, nothing signed)" };

  const fresh = await rushr("/v1/trade/build", { body, key: rk });
  if (String(fresh.tx.to).toLowerCase() !== expectTo) return { ok: false, reason: `tx.to changed to ${fresh.tx.to}` };
  const pub = createPublicClient({ chain: robinhood, transport: rpc });
  const wallet = createWalletClient({ account, chain: robinhood, transport: rpc });
  for (const a of fresh.approvals ?? []) {
    const h = await wallet.sendTransaction({ to: a.tx.to, data: a.tx.data, value: BigInt(a.tx.value ?? 0) });
    await pub.waitForTransactionReceipt({ hash: h });
    console.log("  approval", a.kind, h);
  }
  const hash = await wallet.sendTransaction({ to: fresh.tx.to, data: fresh.tx.data, value: BigInt(fresh.tx.value ?? 0) });
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") return { ok: false, reason: `buy reverted ${hash}` };
  if (fresh.followUp?.tx) {
    if (String(fresh.followUp.tx.to).toLowerCase() !== RUSHR_TREASURY) {
      console.log("  fee not paid: recipient is not the Rushr treasury");
    } else {
      const fh = await wallet.sendTransaction({ to: fresh.followUp.tx.to, value: BigInt(fresh.followUp.tx.value), data: "0x" });
      await pub.waitForTransactionReceipt({ hash: fh });
      await rushr("/v1/agents/me/fees", { body: { txHash: fh }, key: rk }).catch((e) => console.log("  fee report:", e.message));
      console.log("  Rushr curve fee paid:", fh);
    }
  }
  return { ok: true, hash, quote: q.quote };
}
