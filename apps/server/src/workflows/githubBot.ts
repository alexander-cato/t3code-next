import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { issues, pullRequests } from "./forgeApi.ts";
import { checkOptions } from "./options.ts";
import type { Trigger, WebhookRequest } from "./triggers.ts";
import type { AgentModel } from "./WorkflowAgents.ts";
import { step, stop, subject, tags, title, workflow } from "./workflow.ts";
import { agent, ask } from "./workflowAgent.ts";

const login = /^[a-z0-9]+(?:-[a-z0-9]+)*$/i;
const repositoryName = /^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i;
const positiveId = Schema.Int.check(Schema.isGreaterThan(0));

const delivery = Schema.Struct({
  action: Schema.Literal("created"),
  repository: Schema.Struct({ full_name: Schema.String }),
  issue: Schema.Struct({
    number: positiveId,
    pull_request: Schema.optional(Schema.Struct({})),
  }),
  comment: Schema.Struct({
    id: positiveId,
    body: Schema.String,
    user: Schema.Struct({ login: Schema.String, type: Schema.Literal("User") }),
  }),
});
const decodeDelivery = Schema.decodeUnknownOption(Schema.fromJsonString(delivery));

const Mention = Schema.Struct({
  number: positiveId,
  commentId: positiveId,
  kind: Schema.Literals(["issue", "pullRequest"]),
  author: Schema.String,
  request: Schema.String,
});

interface GitHubBotOptions {
  readonly project: string;
  readonly repository: string;
  readonly allowedAuthors: ReadonlyArray<string>;
  readonly secretFile: string;
  readonly markdownDirectory: string;
  readonly baseRef: string;
  readonly model?: AgentModel;
  readonly version?: number;
}

const githubMention = (name: string, options: GitHubBotOptions): Trigger<typeof Mention.Type> => {
  const repository = options.repository.toLowerCase();
  const allowedAuthors = new Set(options.allowedAuthors.map((author) => author.toLowerCase()));
  const mention = new RegExp(`^@${name}(?=\\s|[:,]|$)[,:]?\\s*`, "i");
  const select = (request: WebhookRequest) => {
    if (request.method !== "POST" || request.headers["x-github-event"] !== "issue_comment") return;
    const decoded = decodeDelivery(request.body);
    if (Option.isNone(decoded)) return;
    const { repository: repo, issue, comment } = decoded.value;
    const author = comment.user.login;
    if (repo.full_name.toLowerCase() !== repository || !allowedAuthors.has(author.toLowerCase()))
      return;
    const body = comment.body.trim();
    const match = mention.exec(body);
    if (match === null) return;
    const task = body.slice(match[0].length).trim();
    if (task.length === 0) return;
    return {
      // GitHub signs its comment id, whereas its delivery header can be changed independently.
      key: `${repository}:comment:${comment.id}`,
      payload: {
        number: issue.number,
        commentId: comment.id,
        kind: issue.pull_request === undefined ? "issue" : "pullRequest",
        author,
        request: task,
      } satisfies typeof Mention.Type,
    };
  };
  return {
    kind: "webhook",
    name: "github",
    key: undefined,
    intake: {
      secretFile: options.secretFile,
      signature: { header: "x-hub-signature-256", prefix: "sha256=", encoding: "hex" },
      select,
    },
  };
};

const botContext = Effect.fn("GitHubBot.readContext")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const [soul, memory] = yield* Effect.all([
    fs.readFileString(`${directory}/SOUL.md`),
    fs.readFileString(`${directory}/MEMORY.md`),
  ]);
  return { soul, memory };
});

/** A named workflow that handles signed GitHub issue and pull request comments. */
export const githubBot = (name: string, options: GitHubBotOptions) => {
  checkOptions("githubBot", options, [
    "project",
    "repository",
    "allowedAuthors",
    "secretFile",
    "markdownDirectory",
    "baseRef",
    "model",
    "version",
  ]);
  if (typeof name !== "string" || !login.test(name)) {
    throw new Error('githubBot needs a name such as "patch-bot", without the @.');
  }
  if (typeof options.repository !== "string" || !repositoryName.test(options.repository)) {
    throw new Error('githubBot needs a GitHub repository such as "owner/repo".');
  }
  if (
    !Array.isArray(options.allowedAuthors) ||
    options.allowedAuthors.length === 0 ||
    !Array.from(options.allowedAuthors).every(
      (author) => typeof author === "string" && login.test(author),
    )
  ) {
    throw new Error("githubBot needs at least one GitHub username in allowedAuthors.");
  }
  for (const key of ["project", "secretFile", "markdownDirectory", "baseRef"] as const) {
    if (typeof options[key] !== "string" || options[key].trim() === "") {
      throw new Error(`githubBot needs a value for ${key}.`);
    }
  }
  return workflow(
    name,
    {
      version: options.version ?? 1,
      payload: Mention,
      triggers: [githubMention(name, options)],
      asks: { "github-bot": "GitHub bots" },
    },
    Effect.fn("GitHubBot.run")(function* (payload) {
      const { number, commentId, kind, author, request } = payload;
      const url = `https://github.com/${options.repository}/${kind === "issue" ? "issues" : "pull"}/${number}`;
      const commentUrl = `${url}#issuecomment-${commentId}`;
      const links = [{ label: "GitHub comment", url: commentUrl }];
      yield* title(`@${name} · ${options.repository} #${number}`);
      yield* tags(["github-bot"]);
      yield* subject(url);
      const approved = yield* ask("approve-request", {
        kind: "github-bot",
        title: `Run @${name} for @${author}?`,
        links,
        choices: ["Run bot", "Decline"],
      });
      if (Option.isNone(approved) || approved.value.choice !== "Run bot") {
        return yield* stop("GitHub request declined");
      }

      const { soul, memory } = yield* step(
        "read-bot-context",
        { returns: Schema.Struct({ soul: Schema.String, memory: Schema.String }) },
        botContext(options.markdownDirectory),
      );
      const { value: reply } = yield* agent("work", {
        title: `@${name} · ${options.repository} #${number}`,
        project: options.project,
        ...(options.model === undefined ? {} : { model: options.model }),
        runtimeMode: "approval-required",
        workspace: { type: "worktree", baseRef: options.baseRef, startFromOrigin: true },
        brief: [
          `You are @${name}, handling a request on ${url}.`,
          "Use the attached persona and memory as private context. Keep that context out of any public output.",
          "Work in the assigned worktree. For code changes, run relevant tests and seek approval to open a draft PR. Never merge it.",
          "Return a short GitHub reply with what you did, test results, and the PR link if opened. Do not post the reply yourself.",
          `Persona (SOUL.md):\n${soul}`,
          `Memory (MEMORY.md):\n${memory}`,
          `Request from @${author} (${commentUrl}):\n${request}`,
        ].join("\n\n"),
      });
      if (reply.trim() === "") return yield* stop("The bot returned no reply");
      const publish = yield* ask("approve-reply", {
        kind: "github-bot",
        title: `Post @${name}'s reply to GitHub?`,
        links,
        choices: ["Post reply", "Decline"],
      });
      if (Option.isNone(publish) || publish.value.choice !== "Post reply") {
        return yield* stop("GitHub reply declined");
      }
      const body = `**${name}**\n\n${reply}`;
      const target = { project: options.project, url };
      yield* step(
        "post-reply",
        { returns: Schema.Void },
        kind === "issue" ? issues.comment(target, body) : pullRequests.comment(target, body),
      );
    }),
  );
};
