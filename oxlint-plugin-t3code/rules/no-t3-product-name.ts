import { defineRule, type ESTree } from "@oxlint/plugins";

const MESSAGE =
  'This fork is called CCode. Write "CCode" instead of "T3"/"T3 Code" in copy users or agents read, and "CCloud" for the hosted service (T3 Connect, T3 account, T3 relay). Internal identifiers (t3_* tools, t3-thread://, ~/.t3, the t3 command) keep their names.';

// Names of products and companies that are not the fork's, and wire markers.
const KEPT = [
  /\bT3\s+(?:Chat|Tools)\b/g,
  /\bupstream T3 Code\b/g,
  /\bT3 installations?\b/g,
  /\bT3 Code · /g, // peer-link session labels that existing links are matched by
  /\bT3-(?=[A-Z])/g, // headers and trailers such as T3-Mode-Limit
  /\bT3\.(?=\w)/g, // the workflow API global
];
const LOG_CALLEE = /^(?:console|Effect\.log\w*|log\w*)$/u;

function namesT3(text: string | null | undefined): boolean {
  if (!text?.includes("T3")) return false;
  let rest = text;
  for (const kept of KEPT) rest = rest.replace(kept, "");
  return /\bT3\b/u.test(rest);
}

function calleeName(node: ESTree.Node): string {
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression") {
    const object = calleeName(node.object);
    const property =
      node.property.type === "Identifier" || node.property.type === "PrivateIdentifier"
        ? node.property.name
        : "";
    return object === "console" ? "console" : object ? `${object}.${property}` : property;
  }
  return "";
}

// Translator context and log lines are not product copy.
function isExempt(node: ESTree.Node): boolean {
  let current: ESTree.Node | null = node.parent ?? null;
  for (let depth = 0; current && depth < 6; depth++) {
    if (
      (current.type === "Property" &&
        current.key.type === "Identifier" &&
        current.key.name === "context") ||
      (current.type === "JSXAttribute" && current.name.name === "context")
    )
      return true;
    if (current.type === "CallExpression") {
      const name = calleeName(current.callee);
      // Effect's Console prints what the CLI tells its user.
      if (name.startsWith("Console.")) return false;
      return LOG_CALLEE.test(name) || LOG_CALLEE.test(name.split(".").pop() ?? "");
    }
    if (current.type === "ImportDeclaration") return true;
    current = current.parent ?? null;
  }
  return false;
}

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "Keep upstream's T3 product name out of strings and JSX text in this fork.",
    },
  },
  create(context) {
    const check = (node: ESTree.Node, text: string | null | undefined) => {
      if (namesT3(text) && !isExempt(node)) context.report({ node, message: MESSAGE });
    };
    return {
      Literal(node) {
        if (typeof node.value === "string") check(node, node.value);
      },
      TemplateElement(node) {
        check(node, node.value.cooked);
      },
      JSXText(node) {
        check(node, node.value);
      },
    };
  },
});
