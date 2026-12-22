import { expect, it } from "vitest";
import { hexToHsv, hsvToHex } from "./colorMix";
it.each(["#B69AFF", "#7BE2BB", "#F9C66C", "#F49CC8", "#8CBFFF", "#FFFFFF", "#000000", "#FF0000", "#00FF00", "#0000FF"])(
  "keeps %s through the picker", (hex) => expect(hsvToHex(hexToHsv(hex))).toBe(hex));
