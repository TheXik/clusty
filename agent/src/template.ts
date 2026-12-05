// The brief template (ROUND7 item 4, after Anthropic's "multi-agent research system": every
// subagent gets an objective, an output format, boundaries and done criteria, plus an effort
// budget, and hands back a reference instead of a wall of text). spawn_worker and a send_to_terminal
// that starts a task must carry these fields. The text the worker gets is composed by code from
// them, so what Lukáš signs is exactly what is sent, and the ledger keeps the fields.
import { asciiUserRef, userRef } from './prompt.ts';
import { hasInvisible, sanitizeLabel, stripControl } from './sanitize.ts';

export interface BriefSpec {
  /** What to achieve. */
  objective: string;
  /** What to hand back and in what form. */
  output: string;
  /** What not to touch, scope limits. */
  boundaries: string;
  /** Concrete done criteria. */
  done: string;
  /** Optional effort budget ("about 20 minutes", "at most 3 files"). */
  budget?: string;
}

export const SPEC_FIELDS = ['objective', 'output', 'boundaries', 'done'] as const;
export const SPEC_MAX = { objective: 400, output: 400, boundaries: 600, done: 400, budget: 120 } as const;
export const CONTEXT_MAX = 2500;

/** Where a spawned worker writes its hand-back, next to its task file. */
export const RESULT_FILE = 'result.md';

export class TemplateError extends Error {}

const field = (v: unknown, max: number, multiline: boolean, name = 'a brief field') => {
  const s = String(v ?? '');
  if (hasInvisible(s)) throw new TemplateError('brief contains invisible characters, refused');
  // Too long is refused, never cut: what Lukáš approves is exactly what the worker gets.
  const clean = multiline ? stripControl(s, { keepNewlines: true }).replace(/\t/g, ' ').trim() : sanitizeLabel(s, s.length + 1);
  if (clean.length > max) throw new TemplateError(`${name} is longer than ${max} characters`);
  return clean;
};

/**
 * Defaults code fills in when the model gives only the objective (ROUND8 item 4). They are part of
 * the signed args, so Lukáš approves exactly what the worker gets.
 */
export const SPEC_DEFAULTS: Readonly<Omit<BriefSpec, 'objective' | 'budget'>> = {
  output: 'A short summary of what you changed and the result',
  boundaries: 'Stay inside this project folder. Ask before anything destructive or irreversible',
  done: 'The objective is met and checked',
};

/**
 * The brief fields of a tool input. Null when none is set. Only the objective is required (ROUND8
 * item 4): output, boundaries and done fall back to SPEC_DEFAULTS. Throws TemplateError when the
 * objective is missing or a field is invalid.
 */
export function specFrom(input: Record<string, unknown>, opts: { multiline?: boolean } = {}): BriefSpec | null {
  const keys = [...SPEC_FIELDS, 'budget'] as const;
  if (!keys.some((k) => input[k] !== undefined && input[k] !== null && String(input[k]).trim() !== '')) return null;
  const ml = opts.multiline === true;
  const objective = field(input.objective, SPEC_MAX.objective, ml, 'objective');
  if (!objective) throw new TemplateError('the brief template needs an objective (output, boundaries and done are optional)');
  const spec: BriefSpec = {
    objective,
    output: field(input.output, SPEC_MAX.output, ml, 'output') || SPEC_DEFAULTS.output,
    boundaries: field(input.boundaries, SPEC_MAX.boundaries, ml, 'boundaries') || SPEC_DEFAULTS.boundaries,
    done: field(input.done, SPEC_MAX.done, ml, 'done') || SPEC_DEFAULTS.done,
  };
  const budget = field(input.budget, SPEC_MAX.budget, false, 'budget');
  if (budget) spec.budget = budget;
  return spec;
}

/** A stored spec read back from the ledger file (data): every field cleaned again, null when incomplete. */
export function cleanSpec(raw: unknown): BriefSpec | null {
  if (!raw || typeof raw !== 'object') return null;
  // Code always stores the full template (defaults filled in), so a stored half template is not ours.
  if (SPEC_FIELDS.some((k) => !String((raw as Record<string, unknown>)[k] ?? '').trim())) return null;
  try {
    return specFrom(raw as Record<string, unknown>, { multiline: true });
  } catch {
    return null;
  }
}

/** The task file of a spawned worker. */
export function composeWorkerPrompt(spec: BriefSpec, context = '', userName?: string): string {
  const ctx = context.trim();
  return [
    `Objective: ${spec.objective}`,
    ...(ctx ? [`Context from ${userRef(userName)}: ${ctx}`] : []),
    `Output: ${spec.output}`,
    `Boundaries: ${spec.boundaries}`,
    `Done when: ${spec.done}`,
    ...(spec.budget ? [`Budget: ${spec.budget}`] : []),
    `When done: write your result, the test output and the git diff --stat to ${RESULT_FILE} in the folder of this task file, then end with one line: DONE: <absolute path of that ${RESULT_FILE}>`,
  ].join('\n');
}

/** The single line typed into an existing Claude for a new task. */
export function composeTaskText(spec: BriefSpec, context = '', userName?: string): string {
  const ctx = sanitizeLabel(context, 600);
  const parts = [
    `Objective: ${spec.objective}`,
    // ASCII name ("Lukáš" -> "Lukas"): the typed line is code-built and must not trip the non-ASCII warning (ROUND8).
    ...(ctx ? [`Context from ${asciiUserRef(userName)}: ${ctx}`] : []),
    `Output: ${spec.output}`,
    `Boundaries: ${spec.boundaries}`,
    `Done when: ${spec.done}`,
    ...(spec.budget ? [`Budget: ${spec.budget}`] : []),
    'When done: write your result, the test output and the git diff --stat to a file in the system temp folder, then end with one line: DONE: <absolute path of that file>',
  ];
  return parts.map((p) => sanitizeLabel(p, 800).replace(/[.\s]+$/, '')).join('. ') + '.';
}
