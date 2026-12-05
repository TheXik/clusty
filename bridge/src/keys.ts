// Key names from Protocol v1 to the bytes iTerm2 should receive.
export const KEYS: Record<string, string> = {
  enter: "\r",
  esc: "\x1b",
  tab: "\t",
  "shift-tab": "\x1b[Z",
  "ctrl-c": "\x03",
  "ctrl-d": "\x04",
  "ctrl-z": "\x1a",
  "ctrl-l": "\x0c",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  backspace: "\x7f",
  pgup: "\x1b[5~",
  pgdn: "\x1b[6~",
};

/** Bytes for a protocol key name, or undefined. Own properties only ("constructor" is not a key). */
export function keyBytes(name: unknown): string | undefined {
  return typeof name === "string" && Object.hasOwn(KEYS, name) ? KEYS[name] : undefined;
}
