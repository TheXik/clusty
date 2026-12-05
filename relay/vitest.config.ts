// Tests run inside workerd through @cloudflare/vitest-plugin (the renamed @cloudflare/vitest-pool-workers).
// The relay's PUSH service binding is replaced by a mock that records calls; the push worker itself is
// tested directly with a stub fetch (test/push.test.ts), so no request ever leaves the machine.
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

interface Call { platform: string; env: string; token: string; ct: string; collapseId?: string }
const calls: Call[] = [];

async function pushMock(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/__calls") return Response.json(calls);
  if (url.pathname === "/__reset") { calls.length = 0; return Response.json({ ok: true }); }
  const body = (await req.json()) as Call;
  calls.push(body);
  // Tokens starting with "dead" (valid hex, so the relay accepts them) behave like APNs 410 Unregistered.
  if (body.token.startsWith("dead")) return Response.json({ status: 410, reason: "Unregistered", dead: true });
  return Response.json({ status: 200, dead: false });
}

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // A small daily byte quota so the quota test can hit it with a few frames.
        bindings: { FRAMES_PER_SEC: "100", FRAMES_BURST: "300", BYTES_PER_DAY: "2000000" },
        serviceBindings: { PUSH: pushMock as never },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 20_000,
  },
});
