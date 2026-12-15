import { describe, expect, it } from "vitest";
import qrcode from "qrcode-generator";
import { qrPath, QUIET } from "./qr";

describe("QR de la JAM", () => {
  const url = "https://armando-trejo.github.io/murmur/jam/#" + "a".repeat(22);
  it("draws exactly the squares of the code, with nothing on top", () => {
    const qr = qrcode(0, "M"); qr.addData(url); qr.make();
    const { d, n } = qrPath(url);
    const drawn = new Set<string>();
    for (const [, x, y, w] of d.matchAll(/M(\d+) (\d+)h(\d+)/g)) for (let i = 0; i < +w; i++) drawn.add(+x + i + "," + y);
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) expect(drawn.has(c + "," + r)).toBe(qr.isDark(r, c));
  });
  it("keeps the squares large and the white margin of the standard", () => {
    expect(qrPath(url).n).toBeLessThanOrEqual(37);
    expect(QUIET).toBe(4);
  });
});
