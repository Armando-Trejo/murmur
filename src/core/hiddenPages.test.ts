import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// 2.28.0 shipped with Inicio on top of every tab: a `display` rule beat the browser's own `[hidden]`.
it("keeps Inicio out of the other tabs, whatever its styles say", () => {
  expect(readFileSync("src/App.tsx", "utf8")).toMatch(/hidden=\{tab !== "home"\} className="home-provider-region"/);
  expect(readFileSync("src/v228.css", "utf8")).toMatch(/^\[hidden\] \{ display: none !important; \}/m);
});
