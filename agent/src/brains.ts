// Switchable brain (ROUND8 section C). One set of tools and one gate (tools.ts, gate.ts) serve every
// brain: Claude through the Claude Agent SDK, OpenAI and Gemini through the Vercel AI SDK
// (aibrain.ts). This file holds the provider list, the defaults, the API key files and the
// persisted choice. A key is only ever handed to the provider client: never logged, never in the
// audit, never in the model context, never sent to a phone.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const BRAIN_PROVIDERS = ['claude', 'openai', 'gemini'] as const;
export type BrainProvider = (typeof BRAIN_PROVIDERS)[number];

export interface BrainChoice {
  provider: BrainProvider;
  model: string;
}

/** Defaults from docs/ROUND8.md section C. Not checked against the providers (no key file existed on 2026-11-21). */
export const BRAIN_DEFAULTS: Readonly<Record<BrainProvider, string>> = {
  claude: 'claude-haiku-5-5',
  openai: 'gpt-6.1-terra',
  gemini: 'gemini-3.8-flash',
};

/** Providers that need an API key file, and its name under <PAJAMA_HOME>/keys. */
// Claude too: the Agent SDK never runs on the subscription login, only on an Anthropic API key (env.ts).
export const KEY_FILES: Readonly<Partial<Record<BrainProvider, string>>> = { claude: 'anthropic', openai: 'openai', gemini: 'gemini' };

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

export class BrainError extends Error {
  readonly code: 'E_UNKNOWN_BRAIN' | 'E_BAD_MODEL' | 'E_NEEDS_KEY';
  constructor(code: BrainError['code'], message: string) {
    super(message);
    this.code = code;
    this.name = 'BrainError';
  }
}

export function isBrainProvider(v: unknown): v is BrainProvider {
  return typeof v === 'string' && (BRAIN_PROVIDERS as readonly string[]).includes(v);
}

/** Validated {provider, model}. Throws BrainError. The model id is a label, checked by shape only. */
export function parseBrainChoice(raw: { provider?: unknown; model?: unknown }): BrainChoice {
  if (!isBrainProvider(raw.provider)) throw new BrainError('E_UNKNOWN_BRAIN', `provider must be one of ${BRAIN_PROVIDERS.join(', ')}`);
  const model = raw.model === undefined || raw.model === null || raw.model === '' ? BRAIN_DEFAULTS[raw.provider] : String(raw.model);
  if (!MODEL_RE.test(model)) throw new BrainError('E_BAD_MODEL', 'model must be 1 to 80 letters, digits, dots, dashes, colons or underscores');
  return { provider: raw.provider, model };
}

export type KeyRead = { ok: true; key: string } | { ok: false; reason: string };

/** Why the key file cannot be used, or null when it is fine. Never reads the contents. */
export function keyFileProblem(file: string, uid: number | undefined = process.getuid?.()): string | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    return 'missing';
  }
  if (!st.isFile()) return 'not a regular file';
  if ((st.mode & 0o777) !== 0o600) return `mode ${(st.mode & 0o777).toString(8)}, must be 600`;
  if (uid !== undefined && st.uid !== uid) return 'not owned by this user';
  if (st.size === 0) return 'empty';
  if (st.size > 4096) return 'too large';
  return null;
}

/**
 * The key, checked: a regular 0600 file owned by this user, opened with O_NOFOLLOW and checked again
 * through the descriptor, so a swap between the check and the read cannot hand over another file.
 */
export function readKeyFile(file: string, uid: number | undefined = process.getuid?.()): KeyRead {
  const problem = keyFileProblem(file, uid);
  if (problem) return { ok: false, reason: problem };
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o777) !== 0o600 || (uid !== undefined && st.uid !== uid)) return { ok: false, reason: 'changed while reading' };
    const key = fs.readFileSync(fd, 'utf8').trim();
    if (!/^[\x21-\x7e]{20,400}$/.test(key)) return { ok: false, reason: 'not a key' };
    return { ok: true, key };
  } catch {
    return { ok: false, reason: 'unreadable' };
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* closed */ }
  }
}

/** Text from a provider or the network made safe to log: the key and key-shaped strings replaced, control characters dropped, clipped. */
export function redactKey(text: unknown, key?: string): string {
  let s = String(text ?? '');
  if (key) s = s.split(key).join('[key]');
  s = s
    .replace(/sk-[A-Za-z0-9_*.-]{4,}/g, '[key]')
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[key]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [key]');
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, ' ').slice(0, 200);
}

export interface BrainAvailability {
  provider: BrainProvider;
  model: string;
  /** True when the provider needs a key file and it is missing or refused. Such a brain cannot be selected. */
  needsKey: boolean;
  /** Where Lukáš puts the key (home-relative), for the "add key" help. Only for key providers. */
  keyFile?: string;
  /** Why the key file was refused ("missing", "mode 644, must be 600", ...). Never the contents. */
  keyProblem?: string;
}

export class BrainKeys {
  readonly dir: string;
  private readonly uid: number | undefined;
  constructor(dir: string, uid: number | undefined = process.getuid?.()) {
    this.dir = dir;
    this.uid = uid;
  }
  file(p: BrainProvider): string | null {
    const name = KEY_FILES[p];
    return name ? path.join(this.dir, name) : null;
  }
  problem(p: BrainProvider): string | null {
    const f = this.file(p);
    return f ? keyFileProblem(f, this.uid) : null;
  }
  /** The key (read right before a session starts), or null for a provider without a key file. */
  read(p: BrainProvider): KeyRead | null {
    const f = this.file(p);
    return f ? readKeyFile(f, this.uid) : null;
  }
}

const shown = (p: string) => (p.startsWith(os.homedir() + path.sep) ? `~/${path.relative(os.homedir(), p)}` : p);

/** Every brain with its default model (the current one's own model) and whether it needs a key. */
export function availability(keys: BrainKeys, current: BrainChoice): BrainAvailability[] {
  return BRAIN_PROVIDERS.map((provider) => {
    const file = keys.file(provider);
    const problem = keys.problem(provider);
    return {
      provider,
      model: current.provider === provider ? current.model : BRAIN_DEFAULTS[provider],
      needsKey: problem !== null,
      ...(file ? { keyFile: shown(file) } : {}),
      ...(problem ? { keyProblem: problem } : {}),
    };
  });
}

/** The persisted choice, or null (missing or damaged file). */
export function loadBrainChoice(file: string): BrainChoice | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { provider?: unknown; model?: unknown };
    return parseBrainChoice(raw);
  } catch {
    return null;
  }
}

/** Writes the choice atomically, 0600. */
export function saveBrainChoice(file: string, choice: BrainChoice): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ provider: choice.provider, model: choice.model })}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}
