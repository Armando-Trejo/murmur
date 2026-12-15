// The JAM's guest page also lives in the project's site (GitHub Pages, docs/): that is the one the QR opens.
import { cpSync, readFileSync, writeFileSync } from "node:fs";
const origin = "https://armando-trejo.github.io/murmur/jam/";
cpSync("public/jam", "docs/jam", { recursive: true, filter: (path) => !path.endsWith("ended.html") });
writeFileSync("docs/jam/index.html", readFileSync("public/jam/index.html", "utf8").replaceAll("{{ORIGIN}}", origin));
