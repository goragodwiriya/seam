// Lists interface strings passed to t()/plural() that have no Thai translation,
// and Thai entries no longer used in the source. Run: npm run i18n:check
import fs from "node:fs";
import path from "node:path";

const src = new URL("../src/", import.meta.url).pathname;
const files = fs
  .readdirSync(src)
  .filter((f) => /\.tsx?$/.test(f))
  .map((f) => path.join(src, f));
const used = new Set();
for (const file of files) {
  const text = fs.readFileSync(file, "utf8");
  for (const m of text.matchAll(/\bt\(\s*"((?:[^"\\]|\\.)*)"/g)) used.add(JSON.parse(`"${m[1]}"`));
  for (const m of text.matchAll(/\bplural\([^,]+,\s*"((?:[^"\\]|\\.)*)",\s*"((?:[^"\\]|\\.)*)"/g)) {
    used.add(JSON.parse(`"${m[1]}"`));
    used.add(JSON.parse(`"${m[2]}"`));
  }
}
const thSource = fs.readFileSync(path.join(src, "locales/th.ts"), "utf8");
const th = new Set(
  [...thSource.matchAll(/^\s+("(?:[^"\\]|\\.)*"):/gm)].map((m) => JSON.parse(m[1])),
);
const missing = [...used].filter((k) => !th.has(k)).sort();
const unused = [...th].filter((k) => !used.has(k)).sort();
if (missing.length) console.log("Missing Thai translations:\n  " + missing.join("\n  "));
console.log(
  `${used.size} strings in t()/plural(), ${th.size} Thai entries, ${missing.length} missing.`,
);
if (unused.length)
  console.log(
    `${unused.length} Thai entries are used indirectly or no longer (built at runtime, e.g. status names).`,
  );
process.exit(missing.length ? 1 : 0);
