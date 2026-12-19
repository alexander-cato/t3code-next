import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-t3-product-name", {
  filename: "apps/web/src/components/Example.tsx",
});

describe("t3code/no-t3-product-name", () => {
  rule.valid(
    "allows other products' names, identifiers, and comments",
    `
      // T3 Code renders this.
      const a = "Link T3 Chat";
      const b = "t3_thread_send";
      const c = "T3-Mode-Limit";
      const d = gt({ context: "names a T3 server" })\`Server\`;
      Effect.logInfo("T3 Code started");
    `,
  );

  rule.invalid("reports the product name in a string", `const label = "Restart T3 Code";`);

  rule.invalid("reports a bare T3 in a template", "const label = `Open ${name} in T3`;");

  for (const name of ["T3 Connect", "T3 account", "T3 Cloud", "T3 relay"])
    rule.invalid(`reports the hosted service as ${name}`, `const label = "Sign in to ${name}";`);

  rule.invalid("reports text the CLI prints", `Console.error("Sign in to T3 Connect");`);

  rule.invalid("reports JSX text", `const node = <p>Sending to a T3 thread</p>;`);
});
