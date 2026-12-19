#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- CLI reads flags/prompts via Node built-ins.
// oxlint-disable effecttsgo/global-date -- Invite expirations and user creation record wall-clock timestamps.
// oxlint-disable effecttsgo/global-console -- CLI subcommands write user output directly to stdout/stderr.
import * as NodeCrypto from "node:crypto";
import * as NodeReadlinePromises from "node:readline/promises";

import { loadConnectConfig } from "./config.ts";
import { ConnectDatabase } from "./db.ts";
import { hashPassword, randomOpaqueToken, sha256Hex } from "./relay/RelayCrypto.ts";
import { createConnectServer } from "./server.ts";

function parseFlag(args: ReadonlyArray<string>, name: string): string | undefined {
  const prefix = `--${name}=`;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === `--${name}` && i + 1 < args.length) {
      return args[i + 1];
    }
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length);
    }
  }
  return undefined;
}

function parseTtlMs(raw: string | undefined, defaultMs: number): number {
  if (!raw) return defaultMs;
  const match = /^(\d+)\s*([mhd])$/iu.exec(raw.trim());
  if (!match) {
    throw new Error(`Invalid duration "${raw}" (expected e.g. 30m, 24h, 7d)`);
  }
  const amount = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  if (unit === "m") return amount * 60 * 1_000;
  if (unit === "h") return amount * 60 * 60 * 1_000;
  return amount * 24 * 60 * 60 * 1_000;
}

async function promptLine(question: string): Promise<string> {
  const rl = NodeReadlinePromises.createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

function printUsage(): void {
  console.log(`Usage: t3-connect <command>

Commands:
  start                                     Start the self-hosted T3 Connect server (default)
  user create --email <e> [--name <n>] [--password <p>]
  user list
  user reset-password --email <e> [--password <p>]
  user delete --email <e>
  invite create [--ttl 24h]                 Create a single-use registration invite link
  env-snippet                               Print T3 Code client/server build env vars
`);
}

async function runCli(argv: ReadonlyArray<string>): Promise<void> {
  const config = loadConnectConfig();
  const cmd = argv[0] ?? "start";
  const rest = argv.slice(1);

  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    printUsage();
    return;
  }

  if (cmd === "start") {
    const instance = await createConnectServer(config);
    const bound = await instance.listen();
    console.log(
      `T3 Connect server listening on http://${bound.host}:${bound.port} (public URL: ${config.publicUrl}, tunnel domain: *.${config.tunnelBaseDomain})`,
    );

    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      void instance.close().finally(() => {
        process.exit(0);
      });
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  if (cmd === "env-snippet") {
    const oidcIssuer = config.externalOidcIssuer ?? config.publicUrl;
    console.log(`T3CODE_RELAY_URL=${config.publicUrl}`);
    console.log(`T3CODE_OIDC_ISSUER=${oidcIssuer}`);
    console.log("T3CODE_OIDC_WEB_CLIENT_ID=t3-connect-web");
    console.log("T3CODE_OIDC_DESKTOP_CLIENT_ID=t3-connect-desktop");
    console.log("T3CODE_OIDC_MOBILE_CLIENT_ID=t3-connect-mobile");
    console.log("T3CODE_OIDC_CLI_CLIENT_ID=t3-connect-cli");
    if (config.hostedAppUrl) {
      console.log(`T3CODE_HOSTED_APP_URL=${config.hostedAppUrl}`);
    } else if (config.hostedAppHost) {
      console.log(`T3CODE_HOSTED_APP_URL=https://${config.hostedAppHost}`);
    }
    return;
  }

  const db = new ConnectDatabase(config.dbPath);
  try {
    if (cmd === "invite" && rest[0] === "create") {
      const ttlMs = parseTtlMs(parseFlag(rest.slice(1), "ttl"), 24 * 60 * 60 * 1_000);
      const token = randomOpaqueToken(24);
      const nowMs = Date.now();
      db.createInvite({
        token_hash: sha256Hex(token),
        created_at: new Date(nowMs).toISOString(),
        expires_at: new Date(nowMs + ttlMs).toISOString(),
        used_at: null,
      });
      console.log(`${config.publicUrl}/oauth/signup?invite=${encodeURIComponent(token)}`);
      return;
    }

    if (cmd === "user") {
      const sub = rest[0];
      const flags = rest.slice(1);
      if (sub === "list") {
        const users = db.listUsers();
        if (users.length === 0) {
          console.log("No users registered.");
          return;
        }
        for (const u of users) {
          console.log(`${u.id}\t${u.email}\t${u.name}\t${u.created_at}`);
        }
        return;
      }

      if (sub === "create") {
        const email = (parseFlag(flags, "email") ?? (await promptLine("Email: "))).toLowerCase();
        if (!email.includes("@")) throw new Error("A valid email address is required.");
        const name = parseFlag(flags, "name") ?? email.split("@")[0] ?? "User";
        const password =
          parseFlag(flags, "password") ?? (await promptLine("Password (min 8 chars): "));
        if (password.length < 8) throw new Error("Password must be at least 8 characters.");
        const nowIso = new Date().toISOString();
        const userId = NodeCrypto.randomUUID();
        db.createUser({
          id: userId,
          email,
          name,
          password_hash: hashPassword(password),
          created_at: nowIso,
        });
        console.log(`Created user ${email} (${userId})`);
        return;
      }

      if (sub === "reset-password") {
        const email = (parseFlag(flags, "email") ?? (await promptLine("Email: "))).toLowerCase();
        const password =
          parseFlag(flags, "password") ?? (await promptLine("New password (min 8 chars): "));
        if (password.length < 8) throw new Error("Password must be at least 8 characters.");
        const updated = db.updateUserPassword(email, hashPassword(password));
        if (!updated) throw new Error(`User not found: ${email}`);
        console.log(`Updated password for ${email}`);
        return;
      }

      if (sub === "delete") {
        const email = (parseFlag(flags, "email") ?? (await promptLine("Email: "))).toLowerCase();
        const deleted = db.deleteUserByEmail(email, config.publicUrl, new Date().toISOString());
        if (!deleted) throw new Error(`User not found: ${email}`);
        console.log(`Deleted user ${email}`);
        return;
      }
    }

    printUsage();
    process.exitCode = 1;
  } finally {
    db.close();
  }
}

void runCli(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
