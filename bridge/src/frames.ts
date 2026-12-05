// Screen frame streaming: one iTerm2 screen subscription per session, shared by all clients.
// Frames are full ANSI repaints, throttled to 20 fps per session and sent only when changed.
import type { TerminalBackend } from "./backend.ts";
import type { ScreenFrame } from "./terminal/types.ts";
import { log } from "./log.ts";

export const FRAME_INTERVAL_MS = 50; // 20 fps

export interface FrameSink {
  sendFrame(sessionId: string, f: ScreenFrame): void;
}

interface SessionState {
  sinks: Set<FrameSink>;
  last: ScreenFrame | null;
  lastAt: number;
  timer: NodeJS.Timeout | null;
  inflight: boolean;
  dirty: boolean;
}

export class FrameStreamer {
  private s = new Map<string, SessionState>();
  private iterm: TerminalBackend;

  constructor(iterm: TerminalBackend) {
    this.iterm = iterm;
    iterm.on("screen", (sid: string) => this.schedule(sid));
    iterm.on("connected", () => { for (const sid of this.s.keys()) this.schedule(sid); });
  }

  async subscribe(sessionId: string, sink: FrameSink): Promise<void> {
    let st = this.s.get(sessionId);
    if (!st) {
      st = { sinks: new Set(), last: null, lastAt: 0, timer: null, inflight: false, dirty: false };
      this.s.set(sessionId, st);
      try {
        await this.iterm.subscribeScreen(sessionId);
      } catch (e) {
        this.s.delete(sessionId);
        throw e;
      }
    }
    st.sinks.add(sink);
    if (st.last) sink.sendFrame(sessionId, st.last);
    else this.schedule(sessionId);
  }

  unsubscribe(sessionId: string, sink: FrameSink): void {
    const st = this.s.get(sessionId);
    if (!st) return;
    st.sinks.delete(sink);
    if (st.sinks.size === 0) {
      if (st.timer) clearTimeout(st.timer);
      this.s.delete(sessionId);
      this.iterm.unsubscribeScreen(sessionId).catch(() => {});
    }
  }

  unsubscribeAll(sink: FrameSink): void {
    for (const sid of [...this.s.keys()]) this.unsubscribe(sid, sink);
  }

  private schedule(sessionId: string): void {
    const st = this.s.get(sessionId);
    if (!st) return;
    if (st.inflight) { st.dirty = true; return; }
    if (st.timer) return;
    const wait = Math.max(0, st.lastAt + FRAME_INTERVAL_MS - Date.now());
    st.timer = setTimeout(() => { st.timer = null; this.render(sessionId); }, wait);
  }

  private async render(sessionId: string): Promise<void> {
    const st = this.s.get(sessionId);
    if (!st) return;
    st.inflight = true;
    st.lastAt = Date.now();
    try {
      const f = await this.iterm.screenFrame(sessionId);
      if (!st.last || f.ansi !== st.last.ansi || f.cursor.x !== st.last.cursor.x || f.cursor.y !== st.last.cursor.y) {
        st.last = f;
        for (const sink of st.sinks) sink.sendFrame(sessionId, f);
      }
    } catch (e) {
      log.debug("frame render failed", { sessionId, err: String(e) });
    } finally {
      st.inflight = false;
      if (st.dirty) { st.dirty = false; this.schedule(sessionId); }
    }
  }
}
