/** Hue 0-360, saturation and value 0-1. */
export interface Hsv { h: number; s: number; v: number }
export function hexToHsv(hex: string): Hsv {
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255);
  const v = Math.max(r, g, b), span = v - Math.min(r, g, b);
  const h = !span ? 0 : v === r ? ((g - b) / span) % 6 : v === g ? (b - r) / span + 2 : (r - g) / span + 4;
  return { h: (h * 60 + 360) % 360, s: v ? span / v : 0, v };
}
export function hsvToHex({ h, s, v }: Hsv) {
  const part = (n: number) => {
    const k = (n + h / 60) % 6;
    return Math.round((v - v * s * Math.max(0, Math.min(k, 4 - k, 1))) * 255).toString(16).padStart(2, "0");
  };
  return ("#" + part(5) + part(3) + part(1)).toUpperCase();
}
