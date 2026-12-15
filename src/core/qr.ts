import qrcode from "qrcode-generator";

/** White space around the code, in modules: the standard asks for 4 and some phones need it. */
export const QUIET = 4;

/**
 * A QR as one SVG path of plain squares. It is kept standard on purpose: round dots, coloured
 * corners or a logo in the middle look nicer, but some cameras do not read them. Level M gives
 * fewer and larger squares than H, which is only needed when something covers the code.
 */
export function qrPath(text: string) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  let d = "";
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!qr.isDark(r, c)) continue;
      const from = c;
      while (c + 1 < n && qr.isDark(r, c + 1)) c++;
      d += `M${from} ${r}h${c - from + 1}v1h-${c - from + 1}z`;
    }
  }
  return { d, n };
}
