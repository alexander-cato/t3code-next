// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A one-shot CI check; synchronous Node APIs keep it small.
// The fork is called CCode. Upstream syncs keep adding "T3" copy, so this flags catalog messages
// that name T3 outside the upstream names the fork keeps (T3 Connect, T3 Chat, the upstream
// installs it imports from, ...). Source strings are covered by t3code/no-t3-product-name.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const KEPT = [
  /\bT3[\s-](?:Connect|CONNECT|Chat|Tools|Account|account|relay|Konto)\b/g,
  /\bupstream T3 Code\b/g,
  /\bT3 installations?\b/g,
  /\bT3 Code · /g,
];
const namesT3 = (value: unknown) => {
  let text = JSON.stringify(value);
  for (const kept of KEPT) text = text.replace(kept, "");
  return /\bT3\b/.test(text);
};

/** Messages the fork keeps on purpose because they name upstream's store app. */
const KEPT_ENGLISH = new Set([
  "T3 Code app for iPhone and Android",
  "Install T3 Code on your phone and sign in to T3 Connect to get push notifications and Live Activities.",
]);

export function checkProductName(root: string, apps: ReadonlyArray<string>): ReadonlyArray<string> {
  const problems: Array<string> = [];
  for (const app of apps) {
    const dir = NodePath.join(root, app, "src/i18n/translations");
    const read = (file: string): Record<string, unknown> =>
      JSON.parse(NodeFS.readFileSync(NodePath.join(dir, file), "utf8"));
    const en = read("en.json");
    for (const [key, value] of Object.entries(en)) {
      if (namesT3(value) && !(typeof value === "string" && KEPT_ENGLISH.has(value)))
        problems.push(`${app} en.json ${key}: ${JSON.stringify(value)}`);
    }
    // A translation may say T3 only where its English source does.
    for (const file of NodeFS.readdirSync(dir).filter(
      (f) => f.endsWith(".json") && f !== "en.json",
    )) {
      for (const [key, value] of Object.entries(read(file))) {
        if (namesT3(value) && !/\bT3\b/.test(JSON.stringify(en[key])))
          problems.push(`${app} ${file} ${key}: ${JSON.stringify(value)}`);
      }
    }
  }
  return problems;
}
