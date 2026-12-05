// Provider and model per pane for the tree (ROUND8 B). A pane gets `provider` only after
// Provenance verified its foreground process as that CLI's real binary (Claude through the existing
// `kind: "claude"`), and `model` from, best first:
//   1. the model the CLI's own verified hook reported (Codex `model`, agy `modelName`),
//   2. Claude only: the model id the Pajama status line last saw on that account,
//   3. a `--model` / `-m` flag on the running process,
//   4. the CLI's config file (Codex $CODEX_HOME/config.toml, Claude settings.json, agy settings.json),
//   5. the screen (Codex's header box), read once per process,
//   6. the provider's default (Codex gpt-6.2-sol, agy gemini-3.8-flash-medium), else null.
// Codex panes also get their account: the CODEX_HOME of the running process mapped to the
// registry (main = ~/.codex). Everything is cached per pid, nothing here decides a tier.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AccountOpts, listAccounts } from "../accounts.ts";
import { pajamaHome } from "../config.ts";
import { colorOf, configDirOf, type ExecFn, type TabAccount } from "../usage/detect.ts";
import { claimedProvider, cleanModel, configuredModel, modelFromArgv, modelFromScreen, PROVIDERS, readSmall, type ProviderId } from "./registry.ts";

export interface PaneAgent {
  provider: ProviderId;
  model: string | null;
  /** Codex panes: the CODEX_HOME account. Claude accounts stay with the AccountDetector. */
  account?: TabAccount;
}

export interface AgentPanesDeps {
  agentOf: (sessionId: string, job: string) => Promise<ProviderId | null>;
  verifiedAgent: (sessionId: string) => { provider: ProviderId; pid: number } | null;
  onChange: () => void;
  /** Best effort, read once per process when nothing else names a model. */
  screen?: (sessionId: string) => Promise<string>;
  exec?: ExecFn;
  platform?: NodeJS.Platform;
  /** The user's home (tests). */
  home?: string;
  /** PAJAMA_HOME, for the status line's usage files. */
  pajamaHome?: string;
  accounts?: AccountOpts;
  now?: () => number;
}

const RECHECK_MS = 10_000;
const META_MS = 30_000;

const run: ExecFn = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: 3000, maxBuffer: 256 * 1024 }, (e, out) => (e ? reject(e) : resolve(String(out))));
});

interface Meta { pid: number; at: number; argvModel: string | null; configModel: string | null; screenModel: string | null; account?: TabAccount; accountDir: string | null }

export class AgentPanes {
  private readonly d: AgentPanesDeps;
  private verdict = new Map<string, { job: string; provider: ProviderId | null; at: number }>();
  private pending = new Set<string>();
  private meta = new Map<string, Meta>();
  private metaPending = new Set<string>();
  /** sessionId -> the model its verified hook reported, for that pid. */
  private hookModel = new Map<string, { pid: number; model: string }>();

  constructor(d: AgentPanesDeps) { this.d = d; }

  private now(): number { return (this.d.now ?? Date.now)(); }
  private home(): string { return this.d.home ?? os.homedir(); }

  /**
   * Synchronous for the tree. `kind` is the existing verified kind (claude only when Provenance
   * verified Claude Code), `claudeAccountId` the AccountDetector's id for that pane.
   */
  info(sessionId: string, job: string | null, kind: string, claudeAccountId?: string | null): PaneAgent | null {
    let provider: ProviderId | null = null;
    if (kind === "claude") provider = "claude";
    else {
      const claim = claimedProvider(job);
      if (claim && claim !== "claude") {
        const v = this.verdict.get(sessionId);
        if (!v || v.job !== job || this.now() - v.at > RECHECK_MS) this.check(sessionId, job!);
        provider = v && v.job === job ? v.provider : null;
      }
    }
    if (!provider) return null;
    const pid = this.d.verifiedAgent(sessionId);
    if (!pid || pid.provider !== provider) return { provider, model: PROVIDERS[provider].defaultModel };
    const m = this.meta.get(sessionId);
    if (!m || m.pid !== pid.pid || this.now() - m.at > META_MS) this.loadMeta(sessionId, provider, pid.pid);
    const cur = m && m.pid === pid.pid ? m : null;
    const hook = this.hookModel.get(sessionId);
    const model = (hook && hook.pid === pid.pid ? hook.model : null)
      ?? (provider === "claude" ? this.usageModel(claudeAccountId ?? null) : null)
      ?? cur?.argvModel ?? cur?.configModel ?? cur?.screenModel ?? PROVIDERS[provider].defaultModel;
    return { provider, model, ...(cur?.account ? { account: cur.account } : {}) };
  }

  /** A verified hook line named its model (Codex, agy). Kept for the pane's current process. */
  noteHookModel(sessionId: string, provider: ProviderId, model: string | undefined): void {
    const m = cleanModel(model);
    const v = this.d.verifiedAgent(sessionId);
    if (!m || !v || v.provider !== provider) return;
    const prev = this.hookModel.get(sessionId);
    if (prev && prev.pid === v.pid && prev.model === m) return;
    this.hookModel.set(sessionId, { pid: v.pid, model: m });
    this.d.onChange();
  }

  /** Panes that left the tree are forgotten. */
  prune(live: Set<string>): void {
    for (const map of [this.verdict, this.meta, this.hookModel] as Map<string, unknown>[]) {
      for (const sid of [...map.keys()]) if (!live.has(sid)) map.delete(sid);
    }
  }

  private check(sessionId: string, job: string): void {
    if (this.pending.has(sessionId)) return;
    this.pending.add(sessionId);
    this.d.agentOf(sessionId, job).catch(() => null).then((provider) => {
      this.pending.delete(sessionId);
      const prev = this.verdict.get(sessionId);
      this.verdict.set(sessionId, { job, provider, at: this.now() });
      if (!prev || prev.provider !== provider || prev.job !== job) this.d.onChange();
    });
  }

  /** The model id the status line last wrote for a Claude account (usage/<id>.json). */
  private usageModel(accountId: string | null): string | null {
    if (!accountId || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(accountId)) return null;
    const t = readSmall(path.join(this.d.pajamaHome ?? pajamaHome(), "usage", `${accountId}.json`));
    if (!t) return null;
    try { return cleanModel((JSON.parse(t) as { model?: unknown }).model); } catch { return null; }
  }

  private async argvOf(pid: number): Promise<string[]> {
    if ((this.d.platform ?? process.platform) === "linux") {
      try { return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean); } catch { return []; }
    }
    try { return (await (this.d.exec ?? run)("/bin/ps", ["-o", "args=", "-p", String(pid)])).trim().split(/\s+/); } catch { return []; }
  }

  private loadMeta(sessionId: string, provider: ProviderId, pid: number): void {
    if (this.metaPending.has(sessionId)) return;
    this.metaPending.add(sessionId);
    void (async (): Promise<Meta> => {
      const argvModel = modelFromArgv(provider, await this.argvOf(pid));
      let accountDir: string | null = null;
      let account: TabAccount | undefined;
      const env = PROVIDERS[provider].accountEnv;
      if (env) {
        const raw = await configDirOf(pid, { exec: this.d.exec, platform: this.d.platform, name: env });
        if (raw && path.isAbsolute(raw)) {
          accountDir = path.resolve(raw);
          try { accountDir = fs.realpathSync.native(accountDir); } catch { /* compare as given */ }
        }
        if (provider === "codex" && raw !== null) {
          const list = listAccounts(this.d.accounts ?? {}, "codex");
          const defaultDir = path.join(this.home(), ".codex");
          const reg = list.find((a) => a.dir !== null && a.dir === accountDir) ?? (accountDir === null || accountDir === defaultDir ? list[0] : undefined);
          account = { id: reg?.id ?? null, label: reg ? reg.label : "Other account", plan: null, color: colorOf(`codex:${reg?.id ?? accountDir ?? "main"}`) };
        }
      }
      const configModel = configuredModel(provider, accountDir, this.home());
      const prev = this.meta.get(sessionId);
      let screenModel = prev && prev.pid === pid ? prev.screenModel : null;
      if (!screenModel && !argvModel && !configModel && this.d.screen && provider !== "claude") {
        screenModel = modelFromScreen(provider, await this.d.screen(sessionId).catch(() => ""));
      }
      return { pid, at: this.now(), argvModel, configModel, screenModel, accountDir, ...(account ? { account } : {}) };
    })().then((m) => {
      this.metaPending.delete(sessionId);
      const before = JSON.stringify(this.meta.get(sessionId) ?? null, (k, v) => (k === "at" ? undefined : v));
      this.meta.set(sessionId, m);
      if (JSON.stringify(m, (k, v) => (k === "at" ? undefined : v)) !== before) this.d.onChange();
    }, () => { this.metaPending.delete(sessionId); });
  }
}
