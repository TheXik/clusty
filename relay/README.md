# Clusty relay

Hosted connectivity for Clusty, so a phone reaches its bridge without Tailscale. Wire spec: [`../docs/relay-protocol.md`](../docs/relay-protocol.md).

- `src/relay/`: the relay worker. One route (`GET /v2/connect`, WebSocket), one Durable Object per pairing (`RoomDO`, Hibernation API, SQLite storage). It forwards opaque frames between one bridge and its phones and stores only Ed25519 verifiers, push tokens and counters.
- `src/push/`: the push worker. Holds the APNs and FCM credentials, has no public URL, and is reachable only through the relay's `PUSH` service binding. It sends ciphertext with a generic visible alert.
- `client/`: the TypeScript library both ends use (Noise XK, framing, admission, pairing, push sealing). The bridge (Node 24) imports `client/src/index.ts` directly.

Nothing here is wired into the bridge or the iOS app yet. Nothing is deployed.

License: AGPL-3.0 (see `LICENSE`).

## Layout

```
relay/
  wrangler.jsonc        relay worker config (DO binding, migration, PUSH service binding, quota vars)
  push/wrangler.jsonc   push worker config (private, no workers.dev, no routes)
  src/relay/            index.ts (HTTP surface), room.ts (RoomDO), env.ts (bindings, limits)
  src/push/             index.ts (request handling), apns.ts, fcm.ts, jwt.ts
  client/src/           bytes, protocol, noise, transport, keys, pairing, push, session
  client/test/          node:test unit tests (Noise vectors, cross checks against node:crypto)
  test/                 vitest in workerd: relay.test.ts, push.test.ts, e2e.test.ts
```

## Run locally

Install once (the Mac has 8 GB, so heavy commands go through the shared lock):

```sh
cd relay
npm install
```

Tests:

```sh
npm test               # workers tests in workerd (relay, push worker, end to end)
npm run test:client    # client library unit tests on Node 24
npm run typecheck
```

Local dev server with both workers (Miniflare, nothing leaves the machine except real APNs or FCM calls if you give the push worker real secrets):

```sh
npx wrangler dev -c wrangler.jsonc -c push/wrangler.jsonc
```

The relay then listens on `http://127.0.0.1:8787`. A QR for local tests uses `relay=ws://127.0.0.1:8787` (the client accepts `ws://` only for localhost). Local push secrets go into `push/.dev.vars` (ignored by `relay/.gitignore`):

```
APNS_KEY_P8="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
APNS_KEY_ID=ABCDE12345
FCM_SERVICE_ACCOUNT={"project_id":"...","client_email":"...","private_key":"..."}
```

## Deploy (do not run yet)

Order matters, because the relay's service binding needs the push worker to exist.

```sh
npx wrangler login
npx wrangler deploy -c push/wrangler.jsonc
npx wrangler secret put APNS_KEY_P8 -c push/wrangler.jsonc          # contents of AuthKey_XXXX.p8
npx wrangler secret put APNS_KEY_ID -c push/wrangler.jsonc
npx wrangler secret put FCM_SERVICE_ACCOUNT -c push/wrangler.jsonc  # service account JSON, only for Android
npx wrangler deploy -c wrangler.jsonc
```

Then point a custom domain (for example `relay.<your domain>`) at `clusty-relay` and set `workers_dev` to false. Before launch, send one real APNs push from the deployed push worker (see "Open risks").

### Required secrets and vars

| Worker | Name | Kind | Notes |
|---|---|---|---|
| push | `APNS_KEY_P8` | secret | APNs auth key (.p8), PKCS#8 PEM |
| push | `APNS_KEY_ID` | secret | 10-character key id |
| push | `APNS_TEAM_ID` | var | `Y2JC2VK9VP` |
| push | `APNS_BUNDLE_ID` | var | APNs topic, today `com.lukashellesch.pajama` |
| push | `FCM_SERVICE_ACCOUNT` | secret | optional, Android only |
| relay | `FRAMES_PER_SEC`, `FRAMES_BURST`, `BYTES_PER_DAY`, `IDLE_DAYS`, `PUSH_PER_MIN`, `PUSH_PER_DAY`, `NET_CONNECTS_PER_DAY`, `NET_FRAMES_PER_DAY`, `NET_ROWS_PER_DAY` | vars | quotas, defaults in `src/relay/env.ts` |

The relay holds no secret at all.

### Privacy settings

Both configs turn off Workers Logs (`observability.enabled: false`), Logpush and source map upload, and the code never logs frames, tokens or keys. Keep it that way: the threat model in the spec assumes the relay keeps no content logs.

## Cost notes

Durable Objects prices as published on [developers.cloudflare.com/durable-objects/platform/pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) (read 2026-12-04, check again before launch):

| | Workers Free | Workers Paid ($5 per month base) |
|---|---|---|
| DO requests | 100,000 per day | 1 million per month included, then $0.15 per million |
| DO duration | 13,000 GB-s per day | 400,000 GB-s per month included, then $12.50 per million GB-s |
| SQLite rows written | 100,000 per day | 50 million per month included, then $1.00 per million |
| SQLite stored | 5 GB total | 5 GB-month included, then $0.20 per GB-month |

How this design maps onto that:

- Every WebSocket connect is one request. Incoming WebSocket messages count 20 to 1 (100 messages = 5 requests). Outgoing messages are free.
- A phone watching one terminal at 20 frames per second makes the bridge send 72,000 messages per hour, about 3,600 billed requests per hour. A full day of that is about 86,000 requests, close to the whole Free daily allowance for one user. On Paid a month of it is about 2.6 million requests, about $0.39 at $0.15 per million before the included million. Confidence: MODERATE (depends on real frame rates, the bridge throttles to 20 fps only while the screen changes).
- Hibernation: idle sockets do not bill duration. The relay never uses `setTimeout`, so it does not keep itself awake. An object that is idle and could hibernate is not billed for duration even before it does (Workers pricing page, read on 29 December 2026), so a stream of frames costs only the time each one takes.
- Storage writes are small: the room row, verifiers, tokens, one push counter, `last_active` at most hourly, and the byte counter every 1 MiB.
- The relay worker itself is one Workers request per connect (Workers pricing applies on top, not checked here).
- The 1 GiB per day byte quota is about 15 hours of full-repaint frames at 20 KB and 1 fps, or less than an hour at 20 fps. Sending diffs instead of full repaints is the biggest lever on cost and quota.

## Open risks

- APNs needs HTTP/2. Whether Workers outbound `fetch` to `api.push.apple.com` works was not verified (a Workers-specific APNs package exists on npm, which suggests it can, but its docs do not say how). Test one real push before relying on it. Fallback: run the same push code (it only needs `fetch` and WebCrypto) on another host.
- Anyone can create rooms by claiming random room ids. Rooms without a phone die at their pairing expiry, and every client network has a daily budget of connects, messages and rows written. Many networks together can still use up the Free plan, which stops the relay until midnight UTC. A refused connect still costs a Workers request, so keep the zone's rate limiting rule (15 per 10 s and address, checked on 29 December 2026: it does count WebSocket upgrades). The full answer is the Paid plan with a spending limit.
- v1 HTTPS features (upload, screenshots, port previews) have no relay path yet.
