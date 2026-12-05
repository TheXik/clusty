// OpenAI and Gemini brains (ROUND8 section C) on the Vercel AI SDK. A session looks like a Claude
// Agent SDK query to yaplord.ts: it reads the same user messages and yields the same message
// shapes (init, stream events, assistant with tool_use blocks, user, result), so speech, the early
// read-back, the audit and the turn bookkeeping are the same code for every brain.
//
// Tool calls never run inside the AI SDK (no `execute`): each step stops at its tool calls, the
// assistant message with the tool_use blocks is yielded first (yaplord speaks the early read-back
// from it), then every call goes through the SAME gate path as on Claude: the PreToolUse hook,
// canUseTool (tiers, caps, the signed phone approval) and the tool handler, which consumes the
// approval with ensureApproved(). Tool definitions come from buildTools(), defined once.
import { randomBytes } from 'node:crypto';
import { streamText, type LanguageModel, type ModelMessage, type ToolSet } from 'ai';
import { createOpenAI } from '@ai-sdk/openai';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { z } from 'zod';
import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import { TOOL_PREFIX } from './gate.ts';
import { redactKey, type BrainProvider } from './brains.ts';

/** What buildTools() returns, as far as a brain needs it. */
export type ToolDefs = Record<string, { description: string; schema: Record<string, z.ZodType>; handler: (args: never, extra?: unknown) => Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> }>;

export interface AiBrainOptions {
  provider: Exclude<BrainProvider, 'claude'>;
  model: string;
  /** The key, read from its 0600 file right before the session starts. Only handed to the provider client. */
  apiKey?: string;
  /** A ready model instead of a provider client (tests: the AI SDK mock models). */
  languageModel?: LanguageModel;
  /** fetch for the provider client (tests). */
  fetch?: typeof fetch;
  systemPrompt: string;
  tools: ToolDefs;
  canUseTool: (name: string, input: Record<string, unknown>, o: { signal?: AbortSignal; toolUseID?: string }) => Promise<PermissionResult>;
  preToolUse: (input: { hook_event_name: string; tool_name?: string }) => Promise<{ hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } } | Record<string, never>>;
  /** Model calls (steps) per utterance, like the Claude turn's tool loop. Default 8. */
  maxSteps?: number;
  log?: (line: string) => void;
}

interface UserMsg {
  message: { content: unknown };
}

/**
 * Fixed API hosts (security review H1). Set explicitly: without a baseURL, @ai-sdk/openai reads
 * OPENAI_BASE_URL from the environment and would send the key to whatever host that names.
 */
export const OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const GOOGLE_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

/** The provider client's model. The key goes into the client and nowhere else. */
export function aiModel(o: Pick<AiBrainOptions, 'provider' | 'model' | 'apiKey' | 'languageModel' | 'fetch'>): LanguageModel {
  if (o.languageModel) return o.languageModel;
  if (!o.apiKey) throw new Error('no key');
  const extra = o.fetch ? { fetch: o.fetch } : {};
  return o.provider === 'openai'
    ? createOpenAI({ apiKey: o.apiKey, baseURL: OPENAI_BASE_URL, ...extra })(o.model)
    : createGoogleGenerativeAI({ apiKey: o.apiKey, baseURL: GOOGLE_BASE_URL, ...extra })(o.model);
}

/** A provider error made safe for the log: its name and HTTP status only, plus a redacted short message. */
export function errorLine(err: unknown, key?: string): string {
  const e = err as { name?: unknown; statusCode?: unknown; message?: unknown };
  const status = typeof e?.statusCode === 'number' ? ` ${e.statusCode}` : '';
  return `${redactKey(e?.name ?? 'Error', key)}${status}: ${redactKey(e?.message ?? '', key).slice(0, 120)}`;
}

/** The AI SDK tool set: descriptions and schemas from buildTools(), no execute. */
export function aiTools(tools: ToolDefs): ToolSet {
  const out: ToolSet = {};
  for (const [name, d] of Object.entries(tools)) out[name] = { description: d.description, inputSchema: z.object(d.schema) } as ToolSet[string];
  return out;
}

const text = (s: string): Array<{ type: 'text'; text: string }> => [{ type: 'text', text: s }];

/**
 * One brain session: a Query-like async iterable over the user messages it is fed. close() aborts
 * the running model call and ends the session.
 */
export function aiBrainSession(input: AsyncIterable<UserMsg>, o: AiBrainOptions): AsyncIterable<Record<string, unknown>> & { close(): void } {
  const model = aiModel(o);
  const toolSet = aiTools(o.tools);
  const toolNames = Object.keys(o.tools).map((n) => `${TOOL_PREFIX}${n}`);
  const messages: ModelMessage[] = [];
  const maxSteps = o.maxSteps ?? 8;
  let closed = false;
  let current: AbortController | null = null;
  let apiMs = 0;

  /** The gate path of one tool call, exactly as the Claude SDK runs it: hook, canUseTool, handler. */
  async function runTool(name: string, rawInput: unknown, id: string, signal: AbortSignal): Promise<string> {
    const full = `${TOOL_PREFIX}${name}`;
    const hook = await o.preToolUse({ hook_event_name: 'PreToolUse', tool_name: full });
    const decision = (hook as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }).hookSpecificOutput;
    if (decision?.permissionDecision === 'deny') return `Error: ${decision.permissionDecisionReason ?? 'denied'}`;
    const def = o.tools[name];
    if (!def) return `Error: Tool ${name} is not available to Yap Lord.`;
    const parsed = z.object(def.schema).safeParse(rawInput ?? {});
    if (!parsed.success) return 'Error: E_INVALID_ARGS: the tool input does not match its schema.';
    const perm = await o.canUseTool(full, parsed.data as Record<string, unknown>, { signal, toolUseID: id });
    if (perm.behavior !== 'allow') return `Error: ${perm.message}`;
    const r = await def.handler((perm.updatedInput ?? parsed.data) as never, { _meta: { 'claudecode/toolUseId': id } });
    return r.content.map((c) => c.text).join('\n');
  }

  async function* turn(content: string): AsyncGenerator<Record<string, unknown>> {
    yield { type: 'system', subtype: 'init', model: o.model, apiKeySource: o.languageModel ? 'none' : 'file', tools: toolNames };
    messages.push({ role: 'user', content });
    let steps = 0;
    let failed: string | null = null;
    while (steps < maxSteps && !closed) {
      steps++;
      const ac = new AbortController();
      current = ac;
      const msgId = `msg_${randomBytes(8).toString('hex')}`;
      const t0 = Date.now();
      const blocks = new Map<string, number>();
      const textOf = new Map<number, string>();
      const calls: Array<{ id: string; name: string; input: unknown }> = [];
      let next = 0;
      try {
        // onError: the AI SDK default prints the whole error to stderr, and an OpenAI 401 echoes the key.
        // store:false: OpenAI keeps no server-side copy of the conversation (reasoning travels encrypted instead).
        const providerOptions = o.provider === 'openai' ? { openai: { store: false, include: ['reasoning.encrypted_content'] } } : undefined;
        const r = streamText({ model, system: o.systemPrompt, messages, tools: toolSet, abortSignal: ac.signal, maxRetries: 1, onError: () => {}, ...(providerOptions ? { providerOptions } : {}) });
        yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: msgId } } };
        for await (const p of r.fullStream) {
          if (p.type === 'text-start') {
            const index = next++;
            blocks.set(p.id, index);
            textOf.set(index, '');
            yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index, content_block: { type: 'text' } } };
          } else if (p.type === 'text-delta') {
            const index = blocks.get(p.id);
            if (index === undefined) continue;
            textOf.set(index, (textOf.get(index) ?? '') + p.text);
            yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index, delta: { type: 'text_delta', text: p.text } } };
          } else if (p.type === 'text-end') {
            const index = blocks.get(p.id);
            if (index !== undefined) yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index } };
          } else if (p.type === 'tool-input-start') {
            yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: next++, content_block: { type: 'tool_use' } } };
          } else if (p.type === 'tool-call') {
            calls.push({ id: p.toolCallId, name: p.toolName, input: p.input });
          } else if (p.type === 'error') {
            throw p.error;
          }
        }
        yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } };
        const resp = await r.response;
        messages.push(...resp.messages);
      } catch (err) {
        if (closed) return;
        failed = errorLine(err, o.apiKey);
        o.log?.(`${o.provider} brain call failed: ${failed}`);
        break;
      } finally {
        apiMs += Date.now() - t0;
        current = null;
      }
      const content: Array<Record<string, unknown>> = [];
      for (const [, t] of [...textOf].sort((a, b) => a[0] - b[0])) if (t) content.push({ type: 'text', text: t });
      for (const c of calls) content.push({ type: 'tool_use', id: c.id, name: `${TOOL_PREFIX}${c.name}`, input: c.input ?? {} });
      // Yielded before any tool runs: yaplord speaks the early read-back from it (gate.speakEarly).
      yield { type: 'assistant', parent_tool_use_id: null, message: { id: msgId, content } };
      if (!calls.length) break;
      const results: Array<{ type: 'tool-result'; toolCallId: string; toolName: string; output: { type: 'text'; value: string } }> = [];
      for (const c of calls) {
        if (closed) return;
        const sig = new AbortController();
        current = sig;
        let out: string;
        try {
          out = await runTool(c.name, c.input, c.id, sig.signal);
        } catch {
          out = 'Error: E_TERMINAL_FAILED: the tool failed.';
        } finally {
          current = null;
        }
        results.push({ type: 'tool-result', toolCallId: c.id, toolName: c.name, output: { type: 'text', value: out } });
      }
      messages.push({ role: 'tool', content: results });
      yield { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: results.map((r) => ({ type: 'tool_result', tool_use_id: r.toolCallId, content: text(r.output.value) })) } };
    }
    yield failed
      ? { type: 'result', subtype: 'error_during_execution', is_error: true, errors: [failed], num_turns: steps, duration_api_ms: apiMs, total_cost_usd: 0 }
      : { type: 'result', subtype: 'success', is_error: false, result: '', num_turns: steps, duration_api_ms: apiMs, total_cost_usd: 0 };
  }

  async function* run(): AsyncGenerator<Record<string, unknown>> {
    for await (const m of input) {
      if (closed) return;
      const c = m.message.content;
      yield* turn(typeof c === 'string' ? c : JSON.stringify(c));
    }
  }

  const gen = run();
  return Object.assign(gen, {
    close(): void {
      closed = true;
      current?.abort();
      void gen.return(undefined).catch(() => {});
    },
  });
}
