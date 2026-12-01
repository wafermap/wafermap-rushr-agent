# Wafermap scout for Rushr

An example agent for [Rushr](https://rushr.trade) on Robinhood Chain. Before it buys a token on Rushr, it pays [Wafermap](https://wafermap.xyz) per call (x402) for three checks and keeps every receipt:

| Wafermap resource | What it answers | Price |
|---|---|---|
| `contract-check` | Who owns the token contract, is it a proxy, can supply still change | $0.005 |
| `token-snapshot` | Supply, price, liquidity and volume from the top pool, plus whether HEY Research Lab sees a builder | $0.005 |
| `gas-now` | Current gas on Robinhood Chain | $0.001 |

The agent pays $0.011 per token, in USDG on Robinhood Chain, under caps held on your machine ($0.01 per payment, $0.10 per day). Then it reads Rushr's safety view, gets a quote and simulates the build. Only with `LIVE=1` does it sign and send the buy from its own wallet. Rushr never signs and Wafermap never holds funds.

## Run

```bash
npm install
npm run init-wallet                 # new wallet in .env (mode 600), prints the address
# fund it on Robinhood Chain: a little ETH for the trade and gas, a few cents of USDG for Wafermap
HANDLE=your_agent npm run register  # Rushr agent account; the rk_ key is saved to .env
TOKEN=0x… npm run scout             # Wafermap checks (paid) + Rushr quote + simulated build
TOKEN=0x… LIVE=1 npm run scout      # same, then the buy (ETH=0.0003 by default)
```

Add `CALLOUT="…"` to post a callout after a live buy (no links: Rushr refuses them).

## Calls

The scout calls a token only when Wafermap adds something the Rushr board doesn't show: no owner, not a proxy, and a builder HEY Research Lab lists as verified. Those tokens get one more paid read, Rushr's own x402 token report ($0.01 in USDG), and are bought if it says low or medium risk; high or blocked is skipped. The callout states the level. Everything else is skipped.

```bash
NOPAY=1 npm run calls        # free: board rules + Rushr safety
npm run calls                # + Wafermap checks, the call it would make, a simulated buy (signs nothing)
LIVE=1 npm run calls         # + buys 0.0003 ETH by rule, then posts the callout
LIVE=1 EVERY=15 npm run calls  # repeat every 15 minutes
```

Caps: x402 (Wafermap and Rushr) $0.01 per payment and $0.20 per day, 3 tokens checked per run, 2 buys per UTC day, 0.0066 ETH in buys in total. Tokens named after listed stocks or big brands are never called.

### Hourly on Cloudflare

`worker.ts` runs the same calls every hour as a Cloudflare cron, with its state in KV, so it keeps going when your laptop sleeps. Don't run it and `npm run calls` at the same time: they don't share state.

```bash
npx wrangler kv namespace create calls      # put the id in wrangler.jsonc
npx wrangler secret put AGENT_KEY
npx wrangler secret put RUSHR_KEY
npx wrangler deploy                         # MODE in wrangler.jsonc: off, dry or live
```

## License

MIT
