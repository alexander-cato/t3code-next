// oxlint-disable effecttsgo/node-builtin-import -- A one-shot CI check; synchronous Node APIs keep it small.
// The fork is called CCode and its hosted service CCloud. Upstream syncs keep adding "T3" copy, so
// this flags catalog messages, user docs, skills, and native and packaging text that name T3
// outside the names the fork keeps (T3 Chat, T3 Tools, the upstream installs it imports from, ...).
// Source strings under apps/*/src and packages/*/src are covered by t3code/no-t3-product-name.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const KEPT = [
  /\bT3[\s-](?:Chat|Tools)\b/g,
  /\bupstream T3 Code\b/g,
  /\bT3 installations?\b/g,
  /\bT3 Code · /g,
];
const namesT3 = (value: unknown, alsoKept: ReadonlyArray<RegExp> = []) => {
  let text = typeof value === "string" ? value : JSON.stringify(value);
  for (const kept of [...KEPT, ...alsoKept]) text = text.replace(kept, "");
  return /\bT3\b/.test(text);
};

/** Messages the fork keeps on purpose because they name upstream's store app. */
const KEPT_ENGLISH = new Set([
  "T3 Code app for iPhone and Android",
  "Install T3 Code on your phone and sign in with the same account to get push notifications and Live Activities.",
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

/** Text the lint rule cannot see. `kept` names what each group may still say, and why. */
const TEXT: ReadonlyArray<{
  readonly files: ReadonlyArray<string>;
  readonly kept?: ReadonlyArray<RegExp>;
}> = [
  {
    files: ["docs/user/**/*.md", "docs/user/images/*.svg", "docs/README.md", "skills/**/*.md"],
    kept: [
      /\bT3\.(?=\w)|`T3`|= T3;/g, // the workflow API global
      /\bT3-Code-\*/g, // upstream's download names
      /not T3 Code's trademarks/g, // the license answer
      /may use the names T3 Code and T3 Connect|call this service T3 Connect/g, // the operator's own pages and apps
    ],
  },
  {
    files: ["scripts/build-desktop-artifact.ts"],
    kept: [
      /\bT3-Code-/g, // artifact names the updater feed relies on
      /"T3 Code \(Nightly\)"|\?\? "T3 Code"|\bname: "T3 Code"/g, // builds without the fork identity
    ],
  },
  {
    files: ["apps/desktop/scripts/electron-launcher.mjs"],
    kept: [/"T3 Code \((?:Dev|Beta)\)"/g], // the dev bundle name other tools look up
  },
  {
    files: [
      "apps/mobile-nitro/Modules/**/*.{swift,kt}",
      "apps/mobile/modules/*/{ios,android}/**/*.{swift,kt}",
      "native/{hyprland,kde}-snap-shot/src/*.rs",
      "native/browser-secret/*.c",
      "infra/connect/src/**/!(*.test).ts",
      "apps/desktop/gnome-extension/!(*.test).js",
    ],
  },
];

export function checkProductText(root: string): ReadonlyArray<string> {
  const problems: Array<string> = [];
  for (const { files, kept } of TEXT) {
    for (const file of NodeFS.globSync([...files], { cwd: root }).toSorted()) {
      const lines = NodeFS.readFileSync(NodePath.join(root, file), "utf8").split("\n");
      for (const [index, line] of lines.entries()) {
        const comment = !/\.(?:md|svg)$/.test(file) && /^\s*(?:\/\/|\/?\*)/.test(line);
        if (!comment && namesT3(line, kept))
          problems.push(`${file}:${index + 1}: ${line.trim().slice(0, 160)}`);
      }
    }
  }
  return problems;
}
