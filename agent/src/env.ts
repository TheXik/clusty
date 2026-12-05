// Child environment for the Claude Code process the SDK spawns.
// Goal: the SDK runs ONLY on an Anthropic API key (<PAJAMA_HOME>/keys/anthropic), never on the
// Claude subscription login. Anthropic's terms keep subscription OAuth for ordinary use of Claude
// Code itself, and point products built on the Agent SDK at API keys. The caller also checks the
// init frame's apiKeySource and kills a session that is not on the key.

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

/**
 * The child gets an allowlisted environment, never a copy of ours. A denylist misses provider
 * switches (Bedrock, Vertex, gateways), routing (base URLs, sockets, proxies, NODE_OPTIONS),
 * tokens and the session plumbing of a parent Claude Code. The only credential is `apiKey`, set as
 * ANTHROPIC_API_KEY, which Claude Code uses over any login in headless mode.
 */
export const ENV_ALLOW = ['HOME', 'USER', 'LOGNAME', 'PATH', 'SHELL', 'TMPDIR', 'LANG', 'TERM', '__CF_USER_TEXT_ENCODING'] as const;
const ENV_ALLOW_RE = /^LC_[A-Z_]+$/;

/** Set on every child. */
export const CHILD_FLAGS: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
  // No background model calls (titles, suggestions) and no telemetry: measured 1 to 3 s off every turn.
  DISABLE_NON_ESSENTIAL_MODEL_CALLS: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  CLAUDE_AGENT_SDK_CLIENT_APP: 'pajama-yaplord/0.1.0',
};

/**
 * The SDK runs the native Claude Code binary from an optional npm package. If that
 * package is missing (failed optional download), fall back to the user's installed `claude`.
 * Returns undefined to let the SDK use its bundled binary.
 */
export function resolveClaudeExecutable(explicit?: string): string | undefined {
  if (explicit) return explicit;
  const req = createRequire(import.meta.url);
  let bundled = false;
  try {
    const scopeDir = path.dirname(path.dirname(req.resolve('@anthropic-ai/claude-agent-sdk')));
    bundled = existsSync(path.join(scopeDir, `claude-agent-sdk-${process.platform}-${process.arch}`));
  } catch {
    // Not resolvable at runtime: the compiled clusty binary bundles the SDK's JS but never its
    // platform binary, so it always runs the user's installed claude.
    bundled = !(globalThis as { __CLUSTY_COMPILED?: unknown }).__CLUSTY_COMPILED;
  }
  if (bundled) return undefined;
  const dirs = [path.join(os.homedir(), '.local', 'bin'), ...(process.env.PATH ?? '').split(':').filter((d) => path.isAbsolute(d))];
  return dirs.map((d) => path.join(d, 'claude')).find((p) => existsSync(p));
}

export function childEnv(base: NodeJS.ProcessEnv = process.env, apiKey?: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined && ((ENV_ALLOW as readonly string[]).includes(k) || ENV_ALLOW_RE.test(k))) env[k] = v;
  }
  return { ...env, ...CHILD_FLAGS, ...(apiKey ? { ANTHROPIC_API_KEY: apiKey } : {}) };
}

/** The init frame's apiKeySource when the session runs on the key from childEnv. Anything else is refused. */
export const API_KEY_SOURCE = 'ANTHROPIC_API_KEY';

/**
 * Absolute path of the user's installed `claude` for worker tabs, so a shell alias or function
 * named `claude` can never add flags. Undefined when none is found.
 */
export function resolveWorkerClaude(): string | undefined {
  const dirs = [path.join(os.homedir(), '.local', 'bin'), ...(process.env.PATH ?? '').split(':').filter((d) => path.isAbsolute(d))];
  return dirs.map((d) => path.join(d, 'claude')).find((p) => existsSync(p));
}
