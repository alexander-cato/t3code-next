import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { unwrapExpression } from "../utils.ts";

const isFs = (name: unknown) => name === "node:fs" || name === "fs";
const isSync = (name: unknown) => typeof name === "string" && name.endsWith("Sync");
const keyName = (key: ESTree.Node, computed = false) =>
  key.type === "Identifier" && !computed
    ? key.name
    : key.type === "Literal"
      ? key.value
      : undefined;

export default defineRule({
  meta: {
    type: "problem",
    docs: { description: "Keep synchronous filesystem operations off the server event loop." },
  },
  create(context) {
    const report = (node: ESTree.Node) =>
      context.report({
        node,
        message: "Use Effect FileSystem or the asynchronous Node filesystem API in server runtime.",
      });

    const isFsNamespace = (node: ESTree.Node | null, seen = new Set<ESTree.Node>()): boolean => {
      const current = Option.getOrUndefined(unwrapExpression(node));
      if (current === undefined || seen.has(current)) return false;
      seen.add(current);
      switch (current.type) {
        case "AwaitExpression":
          return isFsNamespace(current.argument, seen);
        case "ImportExpression":
          return isFs(keyName(current.source, true));
        case "MemberExpression":
          return (
            keyName(current.property, current.computed) === "default" &&
            isFsNamespace(current.object, seen)
          );
        case "CallExpression":
          return (
            ((current.callee.type === "Identifier" && current.callee.name === "require") ||
              (current.callee.type === "MemberExpression" &&
                current.callee.object.type === "Identifier" &&
                current.callee.object.name === "process" &&
                keyName(current.callee.property, current.callee.computed) ===
                  "getBuiltinModule")) &&
            current.arguments[0] !== undefined &&
            isFs(keyName(current.arguments[0], true))
          );
        case "Identifier": {
          let scope = context.sourceCode.getScope(current);
          while (true) {
            const binding = scope.set.get(current.name);
            if (binding !== undefined) {
              return binding.defs.some((def) => {
                if (def.type === "Variable" && def.node.type === "VariableDeclarator") {
                  return isFsNamespace(def.node.init, seen);
                }
                return (
                  def.type === "ImportBinding" &&
                  (def.node.type === "ImportNamespaceSpecifier" ||
                    def.node.type === "ImportDefaultSpecifier") &&
                  def.parent?.type === "ImportDeclaration" &&
                  isFs(def.parent.source.value)
                );
              });
            }
            if (scope.upper === null) return false;
            scope = scope.upper;
          }
        }
        default:
          return false;
      }
    };

    return {
      ImportDeclaration(node) {
        if (node.importKind === "type" || !isFs(node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (
            specifier.type === "ImportSpecifier" &&
            specifier.importKind !== "type" &&
            isSync(keyName(specifier.imported))
          )
            report(specifier);
        }
      },
      ExportNamedDeclaration(node) {
        if (node.exportKind === "type" || !isFs(node.source?.value)) return;
        for (const specifier of node.specifiers) {
          if (specifier.exportKind !== "type" && isSync(keyName(specifier.local)))
            report(specifier);
        }
      },
      MemberExpression(node) {
        if (isSync(keyName(node.property, node.computed)) && isFsNamespace(node.object))
          report(node);
      },
      VariableDeclarator(node) {
        if (node.id.type !== "ObjectPattern" || !isFsNamespace(node.init)) return;
        for (const property of node.id.properties) {
          if (property.type === "Property" && isSync(keyName(property.key, property.computed))) {
            report(property);
          }
        }
      },
    };
  },
});
