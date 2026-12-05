// iTerm2 reports group colors as "#rrggbb" (sRGB) or "p3#rrggbb[rrggbb]" (Display P3).
// The phone always gets "#rrggbb" sRGB.

function lin(c: number): number { return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }
function gam(c: number): number { return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055; }
function hex2(n: number): string {
  return Math.round(Math.max(0, Math.min(1, n)) * 255).toString(16).padStart(2, "0");
}

function parseHex(h: string): [number, number, number] | null {
  if (/^[0-9a-f]{6}$/i.test(h)) {
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as [number, number, number];
  }
  if (/^[0-9a-f]{12}$/i.test(h)) {
    return [0, 4, 8].map((i) => parseInt(h.slice(i, i + 4), 16) / 65535) as [number, number, number];
  }
  return null;
}

/** Normalizes an iTerm2 color string to sRGB "#rrggbb". Returns null if unparseable. */
export function toSrgbHex(color: string | undefined | null): string | null {
  if (!color) return null;
  const c = color.trim().toLowerCase();
  if (c.startsWith("p3#")) {
    const v = parseHex(c.slice(3));
    if (!v) return null;
    const [r, g, b] = v.map(lin);
    // Display P3 (D65) -> linear sRGB.
    const R = 1.2249401 * r - 0.2249404 * g + 0.0000001 * b;
    const G = -0.0420569 * r + 1.0420571 * g + 0.0000000 * b;
    const B = -0.0196376 * r - 0.0786361 * g + 1.0982735 * b;
    return "#" + [R, G, B].map((x) => hex2(gam(Math.max(0, x)))).join("");
  }
  const v = parseHex(c.replace(/^#/, ""));
  if (!v) return null;
  return "#" + v.map(hex2).join("");
}

/** Validates a color coming from the phone. Accepts "#rrggbb" only. */
export function isHexColor(s: unknown): s is string {
  return typeof s === "string" && /^#[0-9a-fA-F]{6}$/.test(s);
}
