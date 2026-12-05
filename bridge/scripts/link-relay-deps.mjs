// postinstall: the bridge imports the relay client library from ../relay/client/src (docs/relay-protocol.md
// section 17). Node resolves its @noble imports from relay/client, so this links the bridge's own copies
// there (relay/client/node_modules/@noble/*, gitignored). An existing install in relay/ wins and is kept.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const bridge = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const client = path.resolve(bridge, "../relay/client");
if (!fs.existsSync(path.join(client, "package.json"))) process.exit(0);
for (const name of ["ciphers", "curves", "hashes"]) {
  const src = path.join(bridge, "node_modules/@noble", name);
  if (!fs.existsSync(src)) continue;
  // Already resolvable from the client (its own install or the relay workspace root): leave it alone.
  if (fs.existsSync(path.join(client, "node_modules/@noble", name)) || fs.existsSync(path.join(client, "../node_modules/@noble", name))) continue;
  const dir = path.join(client, "node_modules/@noble");
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(path.relative(dir, src), path.join(dir, name), "dir");
}
