// Fails the build if `dist` would not load as an unpacked Chrome extension.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const dist = (path) => fileURLToPath(new URL(`../dist/${path}`, import.meta.url));
const problems = [];

const manifest = JSON.parse(readFileSync(dist("manifest.json"), "utf8"));
const referenced = [
  manifest.background.service_worker,
  manifest.side_panel.default_path,
  ...manifest.content_scripts.flatMap((script) => script.js),
  ...Object.values(manifest.icons),
  ...Object.values(manifest.action.default_icon),
];
for (const path of new Set(referenced)) {
  if (!existsSync(dist(path))) problems.push(`manifest.json refers to a missing file: ${path}`);
}

const content = readFileSync(dist("content.js"), "utf8");
try {
  // Parsing as a classic script rejects static imports, exports and import.meta.
  new vm.Script(content);
} catch (error) {
  problems.push(`content.js is not a classic script: ${error.message}`);
}
if (/\bimport\s*\(/.test(content)) problems.push("content.js contains a dynamic import");

const background = readFileSync(dist("background.js"), "utf8");
if (/\bimport\s*(?:\(|["'{*])|\bfrom\s*["']/.test(background)) {
  problems.push("background.js is not self-contained");
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log("dist verified: manifest files exist, content.js is standalone, background.js is self-contained");
