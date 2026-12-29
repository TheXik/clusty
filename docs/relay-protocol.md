# Clusty v2: hosted relay protocol

Status: draft 1, 2026-12-04. Reference implementation: `relay/` (relay and push workers) and `relay/client/` (TypeScript client for both roles). This document is normative. Where it and the code disagree, fix one of them and the tests.

v2 lets a phone reach its bridge without Tailscale. The phone and the bridge both dial out to a relay on Cloudflare Workers. The relay pairs their sockets and forwards opaque frames. Everything the two ends say to each other runs inside a Noise channel that the relay cannot read. Push notifications leave through a separate push worker and carry only ciphertext.

The v1 direct mode (`wss://<magicdns>:7878/v1`, pinned self-signed certificate, PLAN.md "Protocol v1") stays as it is, as an option for power users.

```
 phone (initiator)                  relay (Workers + RoomDO)                 bridge (responder)
 ─────────────────                  ────────────────────────                 ──────────────────
 WSS /v2/connect  ── admission ──▶  RoomDO(roomId)  ◀── admission ──  WSS /v2/connect
 Noise XK msg 1   ── binary ─────▶  [ch | msg 1]   ─────────────────▶  responder
 Noise XK msg 2   ◀──────────────   msg 2          ◀── [ch | msg 2] ──
 Noise XK msg 3   ── binary ─────▶  [ch | msg 3]   ─────────────────▶  (pairing payload or empty)
 v1 JSON in Noise transport frames, both ways, chunked, rekeyed
                                    push {ct}      ◀── control ───────  sealed push
                                      │ service binding
                                      ▼
                                    push worker ──▶ APNs / FCM ──▶ phone (NSE decrypts)
```

## 1. Notation

| Notation | Meaning |
|---|---|
| `a \|\| b` | byte concatenation |
| `lp(x)` | 2-byte big-endian length of `x`, then `x`. A string is its UTF-8 bytes. Every derived message in this spec uses `lp` for every field, so no two field layouts can collide. |
| `u32be(n)` | 4-byte big-endian unsigned integer |
| `SHA256`, `HMAC` | SHA-256 and HMAC-SHA256 |
| `HKDF(ikm, salt, info, L)` | RFC 5869 HKDF-SHA256 (extract then expand), `info` as UTF-8. Not the Noise HKDF. |
| `b64url` | base64url, RFC 4648 section 5, no padding |
| `b64` | standard base64 with padding |
| `hex` | lowercase hex |
| X25519 | RFC 7748. Implementations MUST reject an all-zero shared secret. |
| Ed25519 | RFC 8032, 32-byte public keys, 64-byte signatures. A private key is its 32-byte seed. |
| ChaChaPoly | IETF ChaCha20-Poly1305 (RFC 8439), 12-byte nonce, 16-byte tag appended to the ciphertext |

The words MUST, MUST NOT and SHOULD are used as in RFC 2119.

## 2. Keys and identifiers

| Name | Size | Created by | Kept by | Purpose |
|---|---|---|---|---|
| bridge static `s_B` | X25519 pair | bridge, once | bridge (0600 file), public half in every QR as `rs` | Noise responder static |
| `pid` | 16 random bytes | bridge, per pairing | bridge, QR | pairing id, part of room id and prologue |
| `s` | 32 random bytes | bridge, per pairing | bridge until used or expired, QR | one-time pairing secret |
| `exp` | unix seconds | bridge | QR | QR dies at this time, at most 300 s after creation (v1 rule) |
| `roomId` | 32 bytes | both, derived | relay sees it | `SHA256(lp("clusty-room") \|\| lp(rs) \|\| lp(pid))` |
| phone static `s_P` | X25519 pair | phone, per pairing | phone keychain, bridge stores the public half | Noise initiator static |
| `roomSecret` | 32 random bytes | phone, per pairing | phone keychain (App Group, for the NSE) | root of the room keys below |
| bridge admit key | Ed25519 seed | derived: `HKDF(ikm = s_B secret, salt = roomId, info = "clusty/v2 bridge-admit", 32)` | nothing to store | bridge admission |
| pair admit key | Ed25519 seed | derived: `HKDF(ikm = s, salt = roomId, info = "clusty/v2 pair-admit", 32)` | nothing to store | phone admission during pairing |
| phone admit key | Ed25519 seed | derived: `HKDF(ikm = roomSecret, salt = roomId, info = "clusty/v2 phone-admit", 32)` | phone | phone admission after pairing |
| `pushEncKey` | 32 bytes | derived: `HKDF(roomSecret, roomId, "clusty/v2 push-enc", 32)` | bridge, phone, phone NSE | push payload AEAD |
| `collapseKey` | 32 bytes | derived: `HKDF(roomSecret, roomId, "clusty/v2 push-collapse", 32)` | bridge | collapse ids |
| SE keys | three P-256 | phone Secure Enclave | as v1 | auth, approval, watch approval (PLAN.md "Approval keys") |

The relay stores only Ed25519 public keys (verifiers), push tokens and counters. It never receives `s`, `roomSecret`, a Noise key or any plaintext.

The bridge SHOULD NOT store `roomSecret` after pairing. It derives `pushEncKey`, `collapseKey` and the phone verifier, stores those, and drops `roomSecret`.

## 3. Pairing QR (v2)

```
clusty://pair?v=2&relay=<url>&rs=<b64url 32 B>&pid=<b64url 16 B>&s=<b64url 32 B>&exp=<unix seconds>
```

- Built with standard URL query encoding (`relay` is percent-encoded).
- `relay` MUST be a `wss://` URL without user info, query or fragment. `ws://` is accepted only for `localhost`, `127.0.0.1` and `[::1]` (development).
- Every parameter MUST appear exactly once. `rs`, `pid` and `s` MUST be b64url without padding and decode to exactly 32, 16 and 32 bytes. `exp` is decimal digits.
- The phone MUST refuse a QR whose `exp` has passed, and SHOULD refuse one whose `exp` is more than 600 s in the future.
- The phone pins `rs` for this pairing. It is the only thing that authenticates the bridge.

## 4. Connecting to the relay

One endpoint, both roles:

```
GET <relay>/v2/connect
Upgrade: websocket
X-Clusty-Room: <hex(roomId), 64 lowercase hex chars>
X-Clusty-Role: bridge | phone
```

- The room id travels only in this header, never in the path or query.
- The request MUST NOT carry an `Origin` header. URLSessionWebSocketTask sends none by default (do not add one), OkHttp sends none, the `ws` package sends none unless asked.
- Any request that is not exactly this (other path, any query string, not GET, no upgrade, an `Origin` header, a malformed room or role) gets the same `404` with the same body. The relay never says whether a room exists.
- Every well-formed request is upgraded, whether or not the room exists.
- Clients SHOULD set the WebSocket binary type to ArrayBuffer (workerd and browsers default to Blob).

Frame kinds on the socket:

| WS frame | Direction | Content |
|---|---|---|
| text | both | relay control message, one JSON object, at most 8192 bytes |
| binary, phone socket | both | exactly one Noise message (handshake or transport), 1 to 65535 bytes |
| binary, bridge socket | both | `u32be(ch) \|\| one Noise message`, 5 to 65539 bytes |

`ch` is a channel id the relay assigns to each phone socket (a random nonzero u32, unique among the room's live sockets). The bridge addresses a phone by `ch`. The phone never sees a channel id on binary frames.

## 5. Admission

1. On upgrade the relay sends `{"t":"challenge","v":2,"nonce":"<b64url 32 B>"}`.
2. The client answers with one text frame:
   ```json
   {"t":"auth","v":2,"sig":"<b64url 64 B>"}
   ```
   `sig = Ed25519.sign(key, lp("clusty/v2 admit") || lp(role) || lp(nonce) || lp(roomId))` where `role` is the ASCII string `bridge` or `phone`, `nonce` the 32 raw challenge bytes and `roomId` the 32 raw bytes.
3. The bridge that creates a room adds a claim (only on the first connect of a new pairing, section 7):
   ```json
   {"t":"auth","v":2,"sig":"...","claim":{"bridge":"<b64url bridge verifier>","pair":"<b64url pair verifier>","pairExp":<unix s>}}
   ```
   A claim is accepted only when the room does not exist yet, `pairExp` is in the future and at most 600 s away, and `sig` verifies under the claimed bridge verifier. The relay then creates the room with that bridge verifier and the pairing verifier.
4. Which verifiers the relay tries:

   | Role | Room state | Accepted verifiers |
   |---|---|---|
   | bridge | exists | the stored bridge verifier |
   | bridge | does not exist | the `claim.bridge` key, if the claim is valid |
   | phone | exists | every stored phone verifier, plus the pairing verifier while `pairExp` has not passed |
   | phone | does not exist | none |

   With no candidate the relay still verifies against a fixed dummy key, so a denial costs the same work either way.
5. Success: the relay answers `ready` (section 6). Failure of any kind (bad JSON, wrong `v`, wrong signature, no room, a claim on an existing room, an invalid claim, a binary frame before auth) closes the socket with **4401 "denied"**. Nothing else is said.
6. One auth attempt per socket. A socket that does not finish admission within 10 s is closed with 4408 (enforced by the room alarm when the room exists. For a room that does not exist, stale pending sockets are closed on the next event, and at most 8 pending sockets are kept per room, the oldest goes first).
7. If the room's daily byte quota is spent, an admitted socket is closed at once with 4429.

Admission proves the client may use this room's relay capacity. It does not authenticate the peer. That is Noise's job (rs pinned from the QR, and the phone static checked by the bridge).

## 6. Relay control messages

Every op a client sends may carry `"id"` (string, at most 64 chars). Replies echo it.

### Relay to client

| Message | To | Meaning |
|---|---|---|
| `{"t":"challenge","v":2,"nonce"}` | both | section 5 |
| `{"t":"ready","v":2,"role":"bridge","phones":[{"ch","pairing"}]}` | bridge | admitted, lists phone sockets already open (`pairing` = admitted with the pairing verifier) |
| `{"t":"ready","v":2,"role":"phone","ch","bridge":bool}` | phone | admitted, `bridge` = a bridge socket is open now |
| `{"t":"peer","ch","up":true,"pairing":bool}` | bridge | a phone socket was admitted |
| `{"t":"peer","ch","up":false}` | bridge | that phone socket is gone, or the bridge sent to an unknown `ch` |
| `{"t":"bridge","up":bool}` | phone | the bridge socket came or went |
| `{"t":"ok","id",...}` | both | op succeeded |
| `{"t":"err","id","code"}` | both | op failed, codes in section 13 |
| `{"t":"pushResult","id","sent","failed","pruned"}` | bridge | reply to `push` |
| `{"t":"pong","id"}` | both | reply to `ping` |

### Bridge to relay

| Op | Fields | Effect |
|---|---|---|
| `pairDone` | `ch`, `verifier` (b64url Ed25519 public key) | Only while a pairing verifier exists and `ch` is a socket admitted with it. Adds `verifier` as a phone verifier, deletes the pairing verifier, rebinds socket `ch` to `verifier` (it stays open), closes every other pairing-admitted socket with 4401. Errors: `E_BAD_REQUEST`, `E_STATE`, `E_LIMIT`. |
| `phoneAdd` | `verifier` | Adds a phone verifier (rotation). At most 4 per room (`E_LIMIT`). |
| `phoneRemove` | `verifier` | Deletes the verifier and its push tokens, closes its sockets with 4403. |
| `kick` | `ch` | Closes that phone socket with 4400. The bridge uses it when a Noise handshake or transport fails, or when an unknown phone static shows up. |
| `push` | `ct`, `collapseId?` | Section 11. |
| `deleteRoom` | | Replies `ok`, closes every socket including this one with 4410, deletes all room storage. Used on revoke (`pajama devices rm`, `pajama kill`) and when the Mac user refuses a pairing. |
| `ping` | | `pong` |

### Phone to relay

| Op | Fields | Effect |
|---|---|---|
| `pushToken` | `platform` (`apns`\|`fcm`), `env` (`sandbox`\|`production`), `token` | Stores one token per platform for this phone verifier (replaces). APNs: 64 to 200 hex chars (stored lowercase). FCM: 20 to 4096 chars of `[A-Za-z0-9:_-]`. Refused with `E_STATE` on a socket still admitted with the pairing verifier. The phone SHOULD send it after every admission, because the relay prunes dead tokens. |
| `pushTokenClear` | | Deletes this phone's tokens. |
| `ping` | | `pong` |

An op of the other role gets `E_ROLE`, an unknown op `E_UNKNOWN_OP`. A text frame that is not a JSON object with a string `t` closes the socket with 4400.

### Data routing

- Phone binary frame: forwarded to the open bridge socket as `u32be(ch) || frame`. Dropped if no bridge is connected (the phone already knows from `bridge up:false`).
- Bridge binary frame: the relay strips the 4 bytes and sends the rest to phone socket `ch`. If there is none, the bridge gets `peer up:false` for that `ch`.
- Order is preserved per socket. The relay never drops a frame between two connected peers. When a limit is hit it closes the sender instead (a silent drop would desync the Noise nonces).
- A new bridge admission replaces the old bridge socket (4409). At most 8 phone sockets per room, a ninth replaces the oldest (4409).

## 7. Pairing flow

1. **Mac:** `pajama pair` creates `pid`, `s`, `exp`, computes `roomId`, the bridge verifier and the pairing verifier, connects with a claim (section 5), waits for `ready`, then shows the QR.
2. **Phone:** scans the QR, generates `s_P`, `roomSecret` and the three SE keys (as v1), connects with role `phone` using the pair admit key, waits for `ready` (and `bridge up` if `ready.bridge` was false).
3. **Noise XK handshake** (section 8). Message 3 carries the pairing payload:
   ```json
   {"t":"pair","v":2,"name":"<1..100 UTF-8 bytes>",
    "pubkey":"<b64 X9.63 65 B>","approvalPubkey":"<b64>","watchApprovalPubkey":"<b64>",
    "roomSecret":"<b64url 32 B>","mac":"<b64 32 B>"}
   ```
   ```
   mac = HMAC(key = s,
              lp("clusty/v2 pair-mac") || lp(pid) || lp(rs) || lp(s_P public) ||
              lp(pubkey) || lp(approvalPubkey) || lp(watchApprovalPubkey) || lp(roomSecret) || lp(name))
   ```
   Keys are the raw 65-byte X9.63 encodings and `roomSecret` the raw 32 bytes. `s_P public` is the static key the phone sends in message 3 (the bridge reads it as the handshake's remote static). The three SE keys MUST differ (as v1).
4. **Bridge:** decrypts message 3, checks the payload (fields, key sizes, distinct keys, name length) and `mac` in constant time. Any failure: `kick` that channel. Then it computes the SAS and asks the Mac user to type the code (v1 behavior: the Mac does not show it).
5. **SAS:** both sides compute it from the final handshake hash `h` (32 bytes):
   ```
   d   = SHA256(lp("clusty/v2 sas") || lp(h))
   SAS = (u32be value of d[0..4]) mod 1 000 000, zero padded to 6 digits, shown as "123 456"
   ```
   The phone shows it and then sends nothing until the bridge answers.
6. **Mac user types the code.** On a match the bridge, in this order:
   1. stores the device `{deviceId, name, pubkey, approvalPubkey, watchApprovalPubkey, noiseStatic: s_P public, roomId, pushEncKey, collapseKey, phoneVerifier, createdAt}` and drops `s` and `roomSecret`,
   2. sends `{"t":"ok","deviceId"}` in the Noise channel,
   3. sends `pairDone {ch, verifier: phone verifier}` to the relay,
   4. sends `{"t":"hello","nonce","serverVersion"}` and continues with auth (section 9).
   On a wrong code, or nothing before `exp`, the bridge sends `{"t":"err","error":"pairing refused"}` and `deleteRoom`.
7. The pairing secret is spent the moment a valid message 3 arrives. A second valid pairing attempt in the same room is refused by the bridge.

The relay deletes a room whose pairing expired before any phone verifier was added (alarm at `pairExp`, close 4410).

## 8. Noise

Protocol: **`Noise_XK_25519_ChaChaPoly_SHA256`**, Noise spec revision 34. Phone = initiator, bridge = responder. Only SHA-256, X25519 and ChaCha20-Poly1305, so iOS needs nothing beyond CryptoKit.

```
XK:
  <- s
  ...
  -> e, es
  <- e, ee
  -> s, se
```

- **Prologue:** UTF-8 `"clusty/v2|"` (10 bytes) followed by the 16 raw `pid` bytes. 26 bytes. A phone and a bridge that disagree on `pid` fail at message 1.
- **Pre-message:** the responder static `rs` from the QR, mixed with `MixHash(rs)` on both sides.
- Protocol name is exactly 32 bytes, so `h` starts as the name bytes (no hash).
- **Message 1** (phone to bridge): `e.pub (32) || ENCRYPT(payload)`, payload MUST be empty, so 48 bytes. The bridge ignores its content.
- **Message 2** (bridge to phone): `e.pub (32) || ENCRYPT(payload)`, payload MUST be empty, 48 bytes. The phone ignores its content.
- **Message 3** (phone to bridge): `ENCRYPT(s.pub) (48) || ENCRYPT(payload)`. Payload: the pairing JSON (section 7) on a pairing connect, empty on a normal connect.
- After message 3 both run `Split()`. Initiator sends with the first cipher and receives with the second, the responder the other way round.
- **Handshake hash** `h` after message 3 is the channel binding for the SAS and for v1 auth signatures.
- Every handshake uses fresh ephemerals. There is no 0-RTT and no session resumption.
- Any decryption failure or DH failure during the handshake: the phone closes its socket (4400) and reconnects later, the bridge sends `kick` for that `ch`.
- Each side restarts the handshake from scratch when the relay reports the other side came back (`bridge up:true` for the phone, a fresh `ch` for the bridge).

Test vector: the cacophony vector for `Noise_XK_25519_ChaChaPoly_SHA256` (handshake hash `cefffc5d1074126cc980ebfe902587ff36ba61dc77d4447ebe0f96dc22ae59d7`, inputs in `relay/client/test/noise.test.ts`) MUST pass, including the three transport messages after the handshake. Source: `haskell-cryptography/cacophony`, `vectors/cacophony.txt`.

## 9. Normal connect and v1 auth over Noise

1. The phone connects with its phone admit key, waits for `ready` and the bridge, and runs XK with an **empty** message 3 payload.
2. The bridge looks up the device whose `noiseStatic` equals the handshake's remote static. None, or a revoked or expired device: `kick` (and, for a revoked device, `phoneRemove`).
3. From here the v1 protocol runs unchanged inside the Noise channel. The bridge sends `{"t":"hello","nonce","serverVersion"}`, the phone sends `{"t":"auth","deviceId","sig"}`.
4. Auth strings change only in the channel binding: the certificate fingerprint `fp` becomes `hex(h)`, and the prefixes get a v2 name so a v1 signature can never be replayed as v2:
   ```
   auth:        "clusty-auth-v2|"       + nonce + "|" + hex(h) + "|" + deviceId
   watch auth:  "clusty-watch-auth-v2|" + nonce + "|" + hex(h) + "|" + deviceId
   ```
   Signed with the same SE keys as v1 (auth key, or the watch approval key for watch auth), ECDSA P-256 SHA-256, DER or raw r||s, base64.
5. The bridge verifies the signature AND that the device's stored `noiseStatic` equals the remote static of this handshake. This pair replaces v1's Tailscale `whois` and node StableID check.
6. Approval signatures (`pajama-approve-v1|approvalId|sha256(actionBytes)|allow`) and Mac challenges (`pajama-mac-v1|...`) never contained `fp` and stay byte for byte the same. They are bound to a session through the server-chosen `approvalId` and `challengeId`, which only exist inside an authenticated Noise channel.
7. v1 features that use separate HTTPS requests (upload, screenshot fetch, port preview) have no relay path yet (section 16).

Close codes inside the v1 protocol (4401, 4403, 4429 from PLAN.md) map onto the relay as follows: the bridge sends the v1 `err` message in the channel and then `kick`s the channel (revoked or expired device: `phoneRemove`).

## 10. Transport framing

Each WebSocket binary frame carries exactly one Noise transport message. Transport messages use an empty associated data.

Plaintext of one transport message (a chunk):

```
byte 0     : header. bit 0x80 = MORE (another chunk of the same message follows). bits 0x7f = type.
bytes 1..  : data, at most 65518 bytes (65535 - 16 tag - 1 header)
```

| Type | Meaning |
|---|---|
| `0x01` | one v1 protocol JSON message, UTF-8, strict (invalid UTF-8 or JSON is fatal) |
| `0x02` to `0x7f` | reserved. A receiver MUST treat an unknown type as fatal. |

- A message is split into chunks in order. All chunks of one message have the same type. The last chunk has MORE clear. An empty message is one chunk with no data.
- A reassembled message MUST NOT exceed 8 MiB. Larger is fatal.
- Fatal means: the phone closes its socket with 4400, the bridge `kick`s the channel. Both then forget the session.
- **Rekey:** each side calls Noise `Rekey()` on its sending cipher after every 4096 messages it sent, and on its receiving cipher after every 4096 messages it received (after the 4096th, 8192nd, ... message, counted from 1). `Rekey()` is `k = ENCRYPT(k, 2^64 - 1, empty, 32 zero bytes)[0..32]` and keeps the nonce counter. No signalling is needed because the counts match on both sides.
- Nonces are the Noise counters (`4 zero bytes || u64le(n)`). They never reset within a session. A new session needs a new handshake.

## 11. Push

### Registration

The phone sends `pushToken {platform, env, token}` to the relay after every admission (section 6). The relay keeps one token per platform per phone verifier.

### Sealing (bridge)

```
plaintext = UTF-8 JSON {"title","subtitle"?,"body","ids"?,"category"?,"thread"?,"quiet"?,"prompt"?}
nonce     = 12 random bytes
ad        = lp("clusty/v2 push") || lp(roomId)
sealed    = 0x02 || nonce || ChaChaPoly.seal(pushEncKey, nonce, plaintext, ad)    (ciphertext || 16-byte tag)
ct        = b64url(sealed)
```

- `prompt` (only on "A terminal needs you"): `{"tool": string|null, "command": string, "hash": 64 hex, "readOnly": bool}`, read from the screen when the alert is sent. `command` is one line of at most 100 code points. `category` is `CLAUDE_PROMPT` (Yes and No) only when `readOnly` is true, else `CLAUDE_PROMPT_OPEN`. A notification answer sends `via: "push"` with `dialogHash` = `prompt.hash`, and the bridge accepts a Yes only for that hash and a read-only tool (`E_OPEN_TO_APPROVE` otherwise). Direct APNs pushes carry only the hash (`pajama.promptHash`), never the tool or command.
- `ct` MUST be 40 to 3072 characters. 3072 b64url characters are 2304 bytes, so the plaintext is at most 2275 bytes. The cap keeps the APNs payload under Apple's 4096-byte limit after base64 and the `aps` dictionary.
- `ids` holds opaque ids for deep links (`sessionId`, `tabId`, `machineId`, ...). Claude alerts carry the session label in `title` and `subtitle` (task, project, branch, see `docs/attention.md`), never screen text. Every other alert keeps the fixed v1 phrases.
- Direct (Tailscale) phones can get the same sealed alerts through the bridge's own APNs key after `push.register` with a `seal` (`docs/attention.md` section 3).
- Collapse id: `collapseId = b64url(HMAC(collapseKey, UTF-8 key)[0..16])`, 22 characters, for example the key `"done:<sessionId>"`. The relay and Apple see only the HMAC.

### Push request (bridge to relay, text frame)

```json
{"t":"push","id":"p1","ct":"<b64url>","collapseId":"<optional, [A-Za-z0-9_-]{1,64}>"}
```

The relay checks the format, then the rate limits (**6 per minute and 300 per UTC day per room**, counted per request, not per token), then sends the request to every token in the room through the push worker, and replies:

```json
{"t":"pushResult","id":"p1","sent":1,"failed":0,"pruned":0}
```

Errors: `E_BAD_REQUEST`, `E_PUSH_OFF` (no push worker bound), `E_NO_TOKENS` (not counted against the limit), `E_RATE`.

Only the bridge socket of a room can push, and only to that room's tokens. The relay and the push worker never see the plaintext.

### Relay to push worker (service binding only)

`POST https://push.internal/v2/send` with `{"platform","env","token","ct","collapseId"?}`. Reply `{"status","reason"?,"dead"}`. `status` 200 means Apple or Google accepted it. The relay deletes the token when `dead` is true.

| Provider | Request | Dead token |
|---|---|---|
| APNs | `POST https://api[.sandbox].push.apple.com/3/device/<token>` by `env`. Headers: `authorization: bearer <ES256 JWT {alg, kid} . {iss: team id, iat}>` (re-signed every 40 min, and after a 403), `apns-push-type: alert`, `apns-topic: <bundle id>`, `apns-priority: 10`, `apns-expiration: now + 3600`, `apns-collapse-id` when given. Body: `{"aps":{"alert":{"title":"Clusty","body":"New activity"},"mutable-content":1,"sound":"default"},"c":"<ct>","v":2}` | HTTP 410, or reason `Unregistered` or `BadDeviceToken` |
| FCM HTTP v1 | `POST https://fcm.googleapis.com/v1/projects/<project>/messages:send` with an OAuth token from the service account (RS256 JWT, scope `firebase.messaging`, cached until 5 min before expiry). Body: `{"message":{"token","data":{"c":"<ct>","v":"2","cid"?},"android":{"priority":"HIGH","ttl":"3600s","collapse_key"?}}}`. Data only, no `notification` block. | HTTP 404, or errorCode `UNREGISTERED` |

### Receiving

- **iOS:** a Notification Service Extension reads `c`, opens it with `pushEncKey` (from the App Group keychain) and `roomId`, and replaces title, body, category, thread id and interruption level (`quiet` = passive, no sound). If decryption fails it leaves the generic "Clusty / New activity" in place. It never logs the plaintext.
- **Android:** the data message handler does the same and posts the notification itself.
- One phone may be paired with several bridges (several rooms). It tries the push key of each room it knows until one opens the box. The AEAD check makes a wrong key fail cleanly.

Live Activity pushes are not supported through the relay in v2.0 (their content state must be readable by the system, section 16).

## 12. Reference vectors

Inputs: bridge static secret = 32 × `0x11`, phone static secret = 32 × `0x22`, `pid` = 16 × `0x33`, `s` = 32 × `0x44`, `roomSecret` = 32 × `0x55`, admission nonce = 32 × `0x66`. Pinned in `relay/client/test/keys.test.ts`.

| Value | Result |
|---|---|
| `rs` (bridge static public) | `7b4e909bbe7ffe44c465a220037d608ee35897d31ef972f07f74892cb0f73f13` |
| phone static public | `0faa684ed28867b97f4a6a2dee5df8ce974e76b7018e3f22a1c4cf2678570f20` |
| `roomId` | `c8e4afa0c918d56531344ae6ea1a7779d33380c839003811a559b3aa980b3566` |
| bridge verifier | `4cfc93c46ddcd414aee58ac612bd1dda73fcb7fe994bb44354ce4c068560b425` |
| pairing verifier | `6b156e643a9853398b76fa839e476c05bd06776cedaac0878133e4cd2a4830e4` |
| phone verifier | `0b6fb49df1715544714279dd1437a08bebc98fc3143f966e306e57bac542a045` |
| `pushEncKey` | `1184af6bead076d89bebe5ced27e547176be5e69386e7c9eee9d7c51643ea08a` |
| `collapseKey` | `37f2b0363e4fd5e375032c4007dc62b9a27f7e9dd4cf6a4f55e15eb71e5fa3ff` |
| admission message (role `phone`) | `000f636c757374792f76322061646d6974000570686f6e65` `0020` + 32 × `66` + `0020` + `roomId` |
| admission signature (phone key, RFC 8032 deterministic) | `00dfffb1ca72d94f5a4cfbfd7e241cc9c5f89af4fd98a2394223ca180b4cfa63e5db48c2cb49e57e4730a551c31be456456bd9799a1ba82ae8b0b1bf7f0f4f09` |
| pairing `mac` (name `Test iPhone`, pubkey `04`+64×`01`, approval `04`+64×`02`, watch `04`+64×`04`) | `FOkmVcECbDu0zZoM0a6jUdPR7k7wMpSz4NfyNrstkgg=` |
| SAS of `h` = 32 × `0x77` | `715799` |
| `ct` for `{"title":"A terminal needs you","body":"Tab 2"}` (JSON exactly as written, nonce 12 × `0x88`) | `AoiIiIiIiIiIiIiIiD8NgynK6AtcDZjhHtIxCh9oscpUKmEOJ7n1hiJDxvjfMuFy5JS-Br2JQEdAXSIFx8u8fbR1_e-vDU0V3xvlrQ` |
| `collapseId` of key `done:session-1` | `BwnpkIjTECj8yAnui3szoA` |

A library that randomizes Ed25519 signatures produces a different but valid admission signature. Check it by verifying, not by comparing bytes.

## 13. Error and close codes

### WebSocket close codes from the relay

| Code | Reason text | When |
|---|---|---|
| 4400 | `kicked`, `bad control` | the bridge kicked this phone, or a malformed control frame |
| 4401 | `denied` (admission), `pairing expired`, `pairing closed` | any admission failure (always `denied`, uniform), an open pairing socket when `pairExp` passes, other pairing sockets at `pairDone` |
| 4403 | `revoked` | `phoneRemove` for this phone |
| 4408 | `timeout`, `too many pending` | no admission within 10 s, or pushed out by newer pending sockets |
| 4409 | `replaced` | a newer bridge, or more than 8 phone sockets |
| 4410 | `room deleted`, `idle`, `pairing expired` | `deleteRoom`, idle reaper, pairing expired without a phone |
| 4413 | `frame size`, `control too big` | binary frame outside the size bounds, or a text frame over 8192 bytes |
| 4429 | `rate`, `daily quota` | frame rate or daily byte quota exceeded, or the client network's budget for the day is used up (section 14) |

Clients SHOULD reconnect with backoff (1 s doubling to 60 s, with jitter) after 4400, 4408, 4409 and 4429, and MUST NOT reconnect automatically after 4401 with the same key more than a few times, 4403 or 4410 (pair again).

### `err` codes in replies to ops

`E_BAD_REQUEST` (malformed field), `E_ROLE` (op of the other role), `E_STATE` (wrong state, for example `pairDone` without a pairing, `pushToken` on a pairing socket), `E_LIMIT` (verifier limit), `E_RATE` (push rate, or no storage budget left for this client network today), `E_PUSH_OFF`, `E_NO_TOKENS`, `E_UNKNOWN_OP`.

## 14. Quotas and limits

| Limit | Value | Configurable (wrangler var) |
|---|---|---|
| frames per room, all sockets, both directions | token bucket, 100 per s, burst 300. Over: the sender is closed 4429 | `FRAMES_PER_SEC`, `FRAMES_BURST` |
| bytes per room per UTC day | 1 GiB. Over: every socket closed 4429, new admissions closed 4429 until the next UTC day | `BYTES_PER_DAY` |
| pushes per room | 6 per minute, 300 per UTC day | `PUSH_PER_MIN`, `PUSH_PER_DAY` |
| connects per client network | 60 per minute (before the room, answered 429), 5,000 per UTC day | `NET_CONNECTS_PER_DAY` |
| messages per client network per UTC day | 1,000,000, charged in steps of 1,000, also when they arrive on a socket the relay already closed. Over: the socket is closed 4429, new connects get 429, and a closed socket that keeps sending restarts its room | `NET_FRAMES_PER_DAY` |
| rows written per client network per UTC day | 5,000, for claims, verifiers, push tokens and pushes. Over: a claim is closed 4429, other writes answer `E_RATE`, `phoneRemove` always works | `NET_ROWS_PER_DAY` |
| idle room lifetime | 30 days since the last admission or traffic (traffic recorded at most hourly), then all storage is deleted | `IDLE_DAYS` |
| phone verifiers per room | 4 | no |
| phone sockets per room | 8 | no |
| pending (unadmitted) sockets per room | 8 | no |
| admission timeout | 10 s | no |
| pairing window | `pairExp` at most 600 s after the claim | no |
| control frame | 8192 bytes | no |
| binary frame | phone 65535, bridge 65539 bytes | no |
| reassembled message (end to end) | 8 MiB | no |
| push ciphertext | 40 to 3072 b64url chars | no |

A client network is one IPv4 address or one IPv6 /48. Its counters live in a separate Durable Object whose ID Cloudflare derives from the address. It stores the day and three numbers and deletes them after the day. A connected socket carries that ID, so its messages can be charged. They exist because every Cloudflare quota is shared by the whole account: without them one client could use it up for everyone. Workers requests are one such quota, and a refused connect still costs one, so the zone's rate limiting rule (15 requests per 10 s and address, it counts WebSocket upgrades too) belongs to this limit.

The frame bucket and the unflushed part of the byte count live in memory and reset when the Durable Object is evicted. The byte count is written to storage every 1 MiB, so an eviction can forgive up to 1 MiB.

## 15. Threat model

| Adversary | Can | Cannot | Mitigation |
|---|---|---|---|
| Relay operator, honest but curious (Cloudflare or us) | see room ids, IPs, connection times, frame sizes and timing, push tokens, push counts | read any message, push content, SAS, pairing secret, room secret, auth keys | Noise XK end to end, push AEAD, the relay stores only verifiers, logs off (`observability`, `logpush` off, no `console.log` of data) |
| Compromised relay (active) | drop, delay, reorder, replay or inject frames, deny service, close sockets, admit anyone | impersonate the bridge (needs `s_B`, pinned via `rs`), impersonate a phone (needs `s_P` and the SE auth key), decrypt, pair a device (needs `s` and the Mac user's SAS) | Noise authenticates both statics, nonces make reorder or replay fatal, the bridge checks `noiseStatic` and the SE signature |
| Network attacker | same as above on the TLS layer | more than the relay can | TLS to Cloudflare, then Noise inside |
| Someone who photographs the QR before it is used | admit to the room during the pairing window, run a handshake, send a pairing payload | finish pairing: the Mac user types the code shown on the legitimate phone, a different handshake gives a different SAS | SAS on the Mac (v1 rule), one-time `s`, 5 min `exp`, `pairDone` closes other pairing sockets |
| Prober guessing room ids | open sockets | learn whether a room exists | 256-bit room ids, uniform 404 and uniform 4401, dummy verification, no room id in URLs |
| Malicious web page | nothing | open a socket from a browser | `Origin` refused with the uniform 404 |
| Flooder with a valid key (or a buggy client) | burn its own room's quota and its network's daily budget | use up the shared quotas from one network | per room frame bucket, daily byte quota, push limits, daily budget per client network |
| Room creation spam | create many rooms (each claim writes a few rows) | read or join existing rooms | rooms without a phone die at `pairExp`, and every claim is charged to the daily row budget of the client network (section 14). Many networks together can still use up the account's free quota |
| Stolen phone (unlocked app data, no Face ID) | admission, push decryption, a Noise session (keychain items) | v1 auth needs the SE auth key (LAContext), approvals need Face ID | v1 SE rules unchanged, revoke with `pajama devices rm` (bridge sends `phoneRemove`) |
| Stolen bridge disk | impersonate the bridge to its phones, send pushes to them | read past traffic (fresh ephemerals give forward secrecy for sessions whose ephemerals are gone) | `s_B` file 0600. Pairing again does not replace `s_B`: delete `~/.pajama/relay-static.key`, restart the bridge and pair every phone again |
| Malicious bridge | push to its own room's phones within limits | reach other rooms or phones | pushes go only to the sender's room tokens |
| Push worker compromise | read push tokens and ciphertexts in transit, send pushes with our APNs key | read push content | AEAD, secrets only in the push worker, no public route |
| Apple or Google | see tokens, timing, ciphertext and the generic alert | read content | the visible alert is fixed, real text only after NSE decryption |
| Old v1 signature replayed as v2 | nothing | pass v2 auth | distinct prefixes (`clusty-auth-v2`), different channel binding |

What v2 does not hide: who talks to the relay and when, how much, and how many pushes a room sends.

## 16. Open items (not built)

- **HTTPS side channels of v1** (upload, screenshot fetch, port preview) have no relay path. Options: a binary stream frame type (`0x02`, reserved) carried in Noise, or keep them direct-mode only.
- **Live Activity** updates need a content state the system can read without an extension. Through the relay that would expose the counts to Apple and the relay.
- **APNs from Workers:** APNs requires HTTP/2. Whether the Workers outbound `fetch` negotiates HTTP/2 with `api.push.apple.com` was not verified here. It needs one real push from a deployed push worker before launch, with a fallback plan if it fails.
- **Full-repaint terminal frames** at 20 fps make up most of the traffic and drive the daily byte quota. Diff frames would cut it.

## 17. Implementation notes

**Swift (CryptoKit only):** `Curve25519.KeyAgreement` for X25519 (check the shared secret is not all zero), `ChaChaPoly` with `ChaChaPoly.Nonce(data:)` built as 4 zero bytes plus the little-endian counter, `SHA256`, `HMAC<SHA256>` (the Noise HKDF is two or three HMAC calls, write it by hand, do not use `HKDF<SHA256>` for it), `HKDF<SHA256>.deriveKey(inputKeyMaterial:salt:info:outputByteCount:)` for the RFC 5869 derivations in section 2, `Curve25519.Signing.PrivateKey(rawRepresentation: seed)` for the Ed25519 admission keys. Run the cacophony vector and section 12 in unit tests. Keep `pushEncKey` and the room ids in a keychain group the Notification Service Extension can read.

**Kotlin:** any X25519, Ed25519 and ChaCha20-Poly1305 provider works (for example BouncyCastle's lightweight API). Same vectors.

**Node (bridge):** import `relay/client/src/index.ts` (`RelayLink`, `BridgeSessions`, `keys`, `pairing`, `push`). It runs on Node 24 with type stripping and only depends on `@noble/curves`, `@noble/ciphers` and `@noble/hashes`.
