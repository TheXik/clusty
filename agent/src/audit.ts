// Append-only audit log of what Yap Lord was asked and what it did. JSON lines, 0600.
// Never contains raw terminal output, typed text or worker prompts: free text is logged as its
// length only. A hash would let a short dictated secret be brute-forced back from the log.

import { appendFileSync, chmodSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets, sanitizeLabel } from './sanitize.ts';

export type AuditEvent = { ev: string } & Record<string, unknown>;
export type AuditLog = (event: AuditEvent) => void;

/**
 * The only string fields logged readable, and only while they look like what they should be: the model can
 * put a sentence anywhere. Every other string is logged as its length, so a new tool argument that holds
 * free text is safe by default.
 */
const READABLE: [name: RegExp, value: RegExp][] = [
  [/^(id|[a-z]+Id|key|kind|color)$/, /^[\w.:#+-]{1,64}$/],
  [/^cwd$/, /^[/~]/],
];
const readable = (k: string, v: string): boolean => READABLE.some(([name, value]) => name.test(k) && value.test(v));

export function defaultAuditPath(): string {
  const home = process.env.PAJAMA_HOME || path.join(os.homedir(), '.pajama');
  return path.join(home, 'logs', 'agent-audit.log');
}

/** Length only. */
export function fingerprint(text: string): { chars: number } {
  return { chars: text.length };
}

/** Redacts tool arguments for the log: the READABLE fields stay, every other string becomes its length. */
export function redactArgs(args: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args ?? {})) {
    if (v === undefined) continue;
    if (typeof v === 'string') out[k] = readable(k, v) ? redactSecrets(sanitizeLabel(v, 200)) : fingerprint(v);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
    else out[k] = '[object]';
  }
  return out;
}

export function createAuditLog(file: string | null = defaultAuditPath(), onError?: (msg: string) => void): AuditLog {
  if (!file) return () => {};
  let ready = false;
  let failed = false;
  return (event) => {
    if (failed) return;
    try {
      if (!ready) {
        mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        ready = true;
      }
      appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`, { mode: 0o600 });
      chmodSync(file, 0o600);
    } catch (err) {
      failed = true;
      onError?.(`audit log disabled: ${(err as Error).message}`);
    }
  };
}
