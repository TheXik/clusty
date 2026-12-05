# protocol-fixtures

Golden JSON files for the wire protocol, shared by every client so the iPhone app and the Android app
decode the exact same messages.

| File | What |
|---|---|
| `v1/server-messages.json` | `[{name, message, expect}]`: hello, tree (nested groups, a null color, an unknown status, a wrong-typed field), auth/snapshot/pair `ok`, `err` with a code, notice, agent status and msg, approval cancel, an unknown type, and four `agent.approval` messages whose `actionBytesB64` uses the agent gate's `stableStringify`. `expect` holds the sha256 of the action bytes and the exact `pajama-approve-v1` strings to sign. |
| `v1/frames.json` | `frame` messages rendered by the bridge's own `bufferToFrame` from the real Claude Code dialog captures in `bridge/test/fixtures`, with the plain rows and the dialog hash `parseDialog` computes. |
| `v1/client-requests.json` | The exact JSON objects the bridge expects for snapshot, subscribe, input, key, tab.create, tab.close, claude.start, agent.approve and auth. |
| `v1/pairing.json` | The v1 pairing vector from PLAN.md (mac `UPzOrsMf…`, SAS `778606`) and a v1 auth string. |
| `relay/vectors.json` | docs/relay-protocol.md section 12 reference vectors and the cacophony `Noise_XK_25519_ChaChaPoly_SHA256` vector. |

## Regenerate

```
node protocol-fixtures/generate.ts
```

Node 24, no `npm install`: it imports only `bridge/src/iterm2/ansi.ts` and `bridge/src/server/dialog.ts`,
which have no runtime dependencies. Commit the regenerated files with the bridge change that caused them.

## Who reads them

- **Android:** `android/app/src/test/java/dev/clusty/app/ProtocolFixturesTest.kt`, `RelayVectorsTest.kt`,
  `NoiseTest.kt` and `WireSignTest.kt` (the test helper walks up from the module to find this folder).
- **iOS (not wired yet):** a test in `ios/Tests/Protocol/main.swift` can read the same files: for each entry
  of `v1/server-messages.json`, `ServerEvent.decode(JSONSerialization.data(withJSONObject: entry["message"]))`
  and compare with `expect`. `ClientRequest.encoded(id:)` output can be compared to `v1/client-requests.json`
  as parsed objects. The existing `ios/Tests/Protocol/run.sh` generates its own fixtures on the fly, so this
  folder does not replace it.
