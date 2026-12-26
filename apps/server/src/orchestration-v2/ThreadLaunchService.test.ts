// oxlint-disable effecttsgo/node-builtin-import -- a named pipe marks when the Git hook starts.
import * as NodeChildProcess from "node:child_process";
import { assert, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import type * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import { launchPending } from "../workspace/launchClaims.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";

const projectId = ProjectId.make("project:launch-test");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};

interface LaunchFixtureOptions {
  readonly databaseLayer?: NonNullable<
    Parameters<typeof McpToolkitSupport.makeMcpTestBaseLayer>[0]
  >["databaseLayer"];
  readonly bindingFault?: { readonly checkout: string; readonly committed: boolean };
  readonly workspaceRoot: string;
  /** Runs after the launch decides to release its first turn, before that commits. */
  readonly beforeRelease?: (
    threads: ThreadManagement.ThreadManagementService["Service"],
    release: { readonly threadId: ThreadId; readonly runId: RunId },
  ) => Effect.Effect<void>;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
}

const makeLaunchFixture = (options: LaunchFixtureOptions) => {
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: options.workspaceRoot,
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: modelSelection,
    defaultThreadEnvMode: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    deletedAt: null,
  } as const;

  const setupCalls: Array<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput> = [];
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-launch-test-",
    ...(options.databaseLayer ? { databaseLayer: options.databaseLayer } : {}),
    name: "thread-launch",
    baseDir: options.workspaceRoot,
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([codexAdapter]),
    ...(options.serverSettings === undefined ? {} : { settings: options.serverSettings }),
  });
  const overrides = Layer.mergeAll(
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (service) =>
        ProjectService.ProjectService.of({
          ...service,
          getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
          getByWorkspaceRoot: () => Effect.succeedSome(project),
        }),
      ),
    ),
    Layer.succeed(
      ProjectSetupScriptRunner.ProjectSetupScriptRunner,
      ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
        runForThread: (input) => {
          setupCalls.push(input);
          return options.runSetup?.(input) ?? Effect.succeed({ status: "no-script" as const });
        },
      }),
    ),
    Layer.effect(
      TextGeneration.TextGeneration,
      Effect.map(TextGeneration.TextGeneration, (service) =>
        TextGeneration.TextGeneration.of({
          ...service,
          generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
          generateBranchName:
            options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
        }),
      ),
    ),
    options.taskFolders ??
      layerTaskFoldersWithGit({
        workspaceRoot: options.workspaceRoot,
        trackedFolders: [],
        thread: null,
      }).pipe(Layer.orDie),
    Layer.effect(
      ManagedProjectFolders.ManagedProjectFolders,
      Effect.map(ManagedProjectFolders.ManagedProjectFolders, (service) =>
        ManagedProjectFolders.ManagedProjectFolders.of({
          ...service,
          scratchRoot: Effect.succeedNone,
          settledScratchRoot: Effect.succeedNone,
          isScratchProject: () => Effect.succeed(false),
          folderForThread: () => Effect.succeedNone,
          namedProjectsRoot: "/projects",
        }),
      ),
    ),
  ).pipe(Layer.provideMerge(base));
  const fault = options.bindingFault;
  const inject = fault
    ? Layer.mergeAll(
        Layer.effect(
          GitWorkflow.GitWorkflowService,
          Effect.map(GitWorkflow.GitWorkflowService, (git) =>
            GitWorkflow.GitWorkflowService.of({
              ...git,
              createWorktree: (input, progress) =>
                git.createWorktree({ ...input, path: fault.checkout }, progress),
            }),
          ),
        ),
        Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, (threads) =>
            ThreadManagement.ThreadManagementService.of({
              ...threads,
              dispatch: (command, expected) => {
                if (
                  command.type !== "thread.metadata.update" ||
                  command.worktreePath !== fault.checkout
                )
                  return threads.dispatch(command, expected);
                const stop = Effect.die("interrupted at metadata commit");
                return fault.committed
                  ? threads.dispatch(command, expected).pipe(Effect.andThen(stop))
                  : stop;
              },
            }),
          ),
        ),
      ).pipe(Layer.provideMerge(overrides))
    : overrides;
  const beforeRelease = options.beforeRelease;
  const layerThreads = beforeRelease
    ? Layer.effect(
        ThreadManagement.ThreadManagementService,
        Effect.map(ThreadManagement.ThreadManagementService, (threads) =>
          ThreadManagement.ThreadManagementService.of({
            ...threads,
            dispatch: (command, expected) =>
              command.type === "prepared-run.release"
                ? beforeRelease(threads, command).pipe(
                    Effect.andThen(threads.dispatch(command, expected)),
                  )
                : threads.dispatch(command, expected),
          }),
        ),
      ).pipe(Layer.provideMerge(inject))
    : inject;
  const layerLaunch = Layer.fresh(ThreadLaunch.layer).pipe(Layer.provideMerge(layerThreads));
  return {
    setupCalls,
    layer: Layer.merge(layerLaunch, EffectOutbox.layer.pipe(Layer.provide(overrides))),
  };
};

const makeGitRepo = Effect.fn("launchTest.makeGitRepo")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
  const repo = path.join(tmp, "repo");
  yield* fs.makeDirectory(repo);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "launch@example.test"],
    ["config", "user.name", "Launch"],
    ["commit", "--allow-empty", "-m", "initial"],
  ]) {
    yield* git.execute({ operation: "launch-test", cwd: repo, args });
  }
  return { tmp, repo, git };
});

const withGitRepo = <A, E>(
  prefix: string,
  run: (ctx: {
    readonly tmp: string;
    readonly repo: string;
    readonly git: GitVcsDriver.GitVcsDriver["Service"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const ctx = yield* makeGitRepo(prefix);
    return yield* run(ctx);
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  );

function launchInput(options: {
  readonly command: string;
  readonly thread?: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchInput["workspaceStrategy"];
}): ThreadLaunch.ThreadLaunchInput {
  return {
    commandId: CommandId.make(options.command),
    ...(options.thread === undefined ? {} : { threadId: ThreadId.make(options.thread) }),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: options.workspace ?? { type: "root" },
    ...(options.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${options.command}:message`),
            text: options.message,
            attachments: [],
          },
        }),
    createdBy: "user",
    creationSource: "web",
  };
}

const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const initial = yield* threads.getThreadProjection(threadId);
    const initialStatus = initial.runs[0]?.status;
    if (
      initialStatus === "starting" ||
      initialStatus === "failed" ||
      initialStatus === "cancelled"
    ) {
      return initial;
    }
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter((stored) => {
        if (stored.event.type !== "run.updated") return false;
        const status = stored.event.payload.status;
        return status === "starting" || status === "failed" || status === "cancelled";
      }),
      Stream.take(1),
      Stream.runDrain,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.live("bounds concurrent first launches to one thread per command and replays idempotently", () =>
  withGitRepo("launch-concurrent-", ({ repo }) =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const reviewPullRequest = {
          host: "github.com",
          repository: "acme/app",
          number: 42,
          url: "https://github.com/acme/app/pull/42",
        };
        const request = {
          reviewPullRequest,
          ...launchInput({
            command: "command:launch:concurrent",
            message: "Race me",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        };
        const results = yield* Effect.all(
          [launches.launch(request).pipe(Effect.exit), launches.launch(request).pipe(Effect.exit)],
          { concurrency: "unbounded" },
        );
        const winner = results.find(Exit.isSuccess);
        assert.isDefined(winner);
        const threadId = winner!.value.threadId;
        for (const result of results) {
          if (Exit.isSuccess(result)) {
            assert.equal(result.value.threadId, threadId);
            continue;
          }
          const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
          assert.equal(error._tag, "ThreadLaunchError");
          const retried = yield* launches.launch(request);
          assert.equal(retried.threadId, threadId);
        }

        const replayed = yield* launches.launch(request);
        assert.equal(replayed.threadId, threadId);

        const listed = yield* threads.listProjectThreads({
          projectId,
          includeSubagents: false,
        });
        assert.equal(listed.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(projection.thread.pullRequests, [
          {
            ...reviewPullRequest,
            source: "agent",
            reviewTarget: true,
            linkedAt: DateTime.formatIso(projection.thread.createdAt),
            snapshot: null,
            stack: null,
          },
        ]);
        assert.equal(projection.messages.length, 1);
        assert.equal(projection.runs.length, 1);
        yield* Deferred.await(setupEntered);
        assert.equal(fixture.setupCalls.length, 1);
        yield* Deferred.succeed(allowSetup, undefined);
        const settled = yield* preparationSettled(threadId);
        assert.equal(settled.runs[0]?.status, "starting");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a client without a base can launch in a plain folder but must choose a branch in a Git repository",
  () =>
    withGitRepo("launch-check-project-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const plain = (yield* Path.Path).join(tmp, "plain");
        yield* fs.makeDirectory(plain);
        const request = { projectId, workspaceStrategy: { type: "worktree" } } as const;
        const resolve = Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy(request),
        );
        assert.deepEqual(
          yield* resolve.pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: plain }).layer)),
          { type: "root" },
        );
        const error = yield* resolve.pipe(
          Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer),
          Effect.flip,
        );
        assert.instanceOf(error, ThreadLaunch.ThreadLaunchBaseRefRequiredError);
        const selected = yield* Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy({
            projectId,
            workspaceStrategy: {
              type: "worktree",
              plainProjectBaseRef: "release",
              repositories: [{ path: repo }],
            },
          }),
        ).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: tmp }).layer));
        assert.deepEqual(selected, {
          type: "worktree",
          baseRef: "release",
          repositories: [{ path: repo }],
        });
      }),
    ),
);

it.live("an agent's launch never starts work above the modes it asks for", () =>
  withGitRepo("launch-mode-ceiling-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const created = yield* launches.launch(
        launchInput({ command: "command:launch:narrowed-retry", thread: "thread:narrowed" }),
      );
      const failed = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:narrowed-retry",
            thread: "thread:narrowed",
            message: "Run this",
          }),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ThreadLaunchError");
      if (failed._tag === "ThreadLaunchError") {
        assert.equal(failed.operation, "dispatch-message");
      }
      const projection = yield* threads.getThreadProjection(created.threadId);
      assert.equal(projection.runs.length, 0);
      assert.equal(projection.messages.length, 0);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a run asked for a result stores what its agent submits once it fits the schema", () =>
  withGitRepo("launch-output-schema-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo, runSetup: () => Effect.never });
    const outputSchema = {
      type: "object",
      properties: { verdict: { enum: ["merge", "fix-first"] } },
      required: ["verdict"],
    };
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:output:launch",
        thread: "thread:output",
        message: "Review it",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch({
        ...input,
        initialMessage: { ...input.initialMessage!, outputSchema },
      });
      const submit = (command: string, json: string) =>
        threads.submitRunOutput({
          threadId: launched.threadId,
          commandId: CommandId.make(command),
          json,
        });

      const rejected = yield* submit("command:output:bad", '{"verdict":"maybe"}').pipe(Effect.flip);
      assert.equal(rejected._tag, "ThreadManagementRunOutputRejectedError");
      const unparsed = yield* submit("command:output:text", "merge").pipe(Effect.flip);
      assert.include(unparsed.message, "not valid JSON");

      const accepted = yield* submit("command:output:good", '{"verdict":"merge","note":"kept"}');
      const stored = (yield* threads.getThreadProjection(launched.threadId)).runs.find(
        (run) => run.id === accepted.runId,
      );
      assert.deepStrictEqual(stored?.outputSchema, outputSchema);
      assert.deepStrictEqual(stored?.output?.value, { verdict: "merge", note: "kept" });

      // Asking for a structured result queues instead of steering into an active run.
      const next = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:output:next"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:output:next"),
        text: "Review it again",
        attachments: [],
        mode: "steer",
        outputSchema,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(next.delivery, "queued");
      assert.deepStrictEqual(next.run.outputSchema, outputSchema);
      assert.isUndefined(next.run.output);

      const unusable = yield* threads
        .sendToThread({
          projectId,
          commandId: CommandId.make("command:output:unusable"),
          threadId: launched.threadId,
          messageId: MessageId.make("message:output:unusable"),
          text: "Review it again",
          attachments: [],
          mode: "queue",
          outputSchema: { $ref: "#/$defs/Missing" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(unusable));
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "a worktree launch runs setup scripts and layout commands only with full-access permission",
  () =>
    withGitRepo("launch-layout-auth-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ran = path.join(tmp, "ran");
        yield* fs.writeFileString(
          path.join(repo, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
            },
          }),
        );
        const state: TaskFoldersTestState = {
          workspaceRoot: repo,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "t3-launch-layout-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );
        const readRan = fs.readFileString(ran).pipe(Effect.orElseSucceed(() => ""));

        yield* Effect.gen(function* () {
          yield* approveLayoutCommands;
          const fixture = makeLaunchFixture({
            workspaceRoot: repo,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const threads = yield* ThreadManagement.ThreadManagementService;

            // Link below full access is refused before running the layout command.
            const limitedLink = yield* launches.launch({
              ...launchInput({
                command: "launch:limited-link",
                thread: "thread:limited-link",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-link" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "auto-accept-edits",
              },
            });
            const limitedResult = yield* preparationSettled(limitedLink.threadId);
            assert.equal(limitedResult.runs[0]?.status, "failed");
            assert.isNull(limitedResult.thread.worktreePath);
            assert.equal(yield* readRan, "");

            // Agent asker below full access is also refused even when requesting full-access child.
            const askerId = ThreadId.make("thread:asker-auto");
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("asker:auto"),
              threadId: askerId,
              projectId,
              title: "Asker",
              modelSelection,
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const belowInput = launchInput({
              command: "launch:below-asker",
              thread: "thread:below-asker",
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: "feature/below-asker" },
            });
            const below = yield* launches.launch({
              ...belowInput,
              initialMessage: { ...belowInput.initialMessage!, senderThreadId: askerId },
              createdBy: "agent",
              creationSource: "mcp",
            });
            assert.equal((yield* preparationSettled(below.threadId)).runs[0]?.status, "failed");
            assert.equal(yield* readRan, "");

            // Full-access link runs both the approved layout command and setup script.
            const full = yield* launches.launch({
              ...launchInput({
                command: "launch:full",
                thread: "thread:full",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/full" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "full-access",
              },
            });
            const fullSettled = yield* preparationSettled(full.threadId);
            assert.equal(fullSettled.runs[0]?.status, "starting");
            assert.equal(yield* readRan, "create\n");
            assert.equal(fixture.setupCalls.length, 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("a plain worktree checkout skips project setup scripts for links below full access", () =>
  withGitRepo("launch-plain-setup-auth-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const limited = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-limited",
          thread: "thread:plain-limited",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-limited" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      });
      assert.equal((yield* preparationSettled(limited.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 0);

      const full = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-full",
          thread: "thread:plain-full",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-full" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "full-access",
        },
      });
      assert.equal((yield* preparationSettled(full.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 1);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("cancels tracked setup before provider work and preserves the claimed checkout", () =>
  withGitRepo("launch-cancel-setup-", ({ repo, git }) =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const input = launchInput({
          command: "command:launch:cancel-setup",
          thread: "thread:cancel-setup",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        });
        const launched = yield* launches.launch(input);
        yield* Deferred.await(setupEntered);
        assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
        assert.isTrue(yield* tracker.cancel(launched.threadId));
        assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
        const projection = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(projection.runs[0]?.status, "failed");
        assert.isNotNull(projection.thread.worktreePath);
        const fs = yield* FileSystem.FileSystem;
        const checkout = projection.thread.worktreePath!;
        assert.isTrue(yield* fs.exists(checkout));
        // The thread may go on in its own checkout; nobody else may use it yet.
        const blocks = (id: string) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* launchPending(sql, fs, yield* Path.Path, id, checkout);
          });
        assert.isFalse(yield* blocks(launched.threadId));
        assert.isTrue(yield* blocks("thread:other"));
        assert.isEmpty(yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)));
        assert.include(yield* git.listLocalBranchNames(repo), projection.thread.branch!);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live.each([
  ["completed", true],
  ["stopped", true],
  ["deleted", false],
] as const)("async setup may still be written once its thread is %s: %s", ([change, allowed]) =>
  withGitRepo("launch-async-setup-", ({ repo }) => {
    const fixture = makeLaunchFixture({
      workspaceRoot: repo,
      runSetup: (input) =>
        Effect.succeed({
          status: "started",
          scriptId: "setup",
          scriptName: "Setup",
          scriptCommand: "install",
          terminalId: "setup",
          cwd: input.worktreePath,
          async: true,
          completion: Effect.never,
        }),
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const { threadId } = yield* launches.launch(
        launchInput({
          command: "launch:async-setup",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      const runId = (yield* preparationSettled(threadId)).runs[0]!.id;
      const owns = fixture.setupCalls[0]!.ownsPreparation!;
      assert.isTrue(yield* owns);
      const commandId = CommandId.make("async-setup:change");
      if (change === "stopped") {
        yield* threads.dispatch({ type: "run.interrupt", commandId, threadId, runId });
        const { runs } = yield* threads.getThreadProjection(threadId);
        assert.include(["interrupted", "cancelled"], runs[0]?.status);
      } else if (change === "deleted") {
        yield* threads.dispatch({ type: "thread.delete", commandId, threadId });
      } else {
        yield* sql`UPDATE orchestration_v2_projection_runs
          SET status = ${change}, payload_json = json_set(payload_json, '$.status', ${change})
          WHERE thread_id = ${threadId}`;
      }
      assert.equal(yield* owns, allowed);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("async setup is not written when a stop beats the first turn's release", () =>
  withGitRepo("launch-stop-first-", ({ repo }) =>
    Effect.gen(function* () {
      const owned = yield* Deferred.make<boolean>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: (input) =>
          Effect.succeed({
            status: "started",
            scriptId: "setup",
            scriptName: "Setup",
            scriptCommand: "install",
            terminalId: "setup",
            cwd: input.worktreePath,
            async: true,
            completion: Effect.never,
          }),
        beforeRelease: (threads, { threadId, runId }) =>
          threads
            .dispatch({
              type: "run.interrupt",
              commandId: CommandId.make("stop-first"),
              threadId,
              runId,
            })
            .pipe(
              Effect.andThen(fixture.setupCalls[0]!.ownsPreparation!),
              Effect.flatMap((owns) => Deferred.succeed(owned, owns)),
              Effect.orDie,
            ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        yield* launches.launch(
          launchInput({
            command: "launch:stop-first",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        assert.isFalse(yield* Deferred.await(owned));
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live.each(["cancelled", "failed", "crashed"] as const)(
  "retries a launch %s during checkout on a new path and keeps the old one",
  (stopped) =>
    withGitRepo("launch-mid-checkout-", ({ repo, git }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const command = (args: ReadonlyArray<string>) =>
          git.execute({ operation: "launch-test", cwd: repo, args });
        const hook = path.join(repo, ".git", "hooks", "post-checkout");
        const entered = path.join(repo, ".git", "entered");
        yield* fs.makeDirectory(path.dirname(hook), { recursive: true });
        // Opening the pipe to read waits until the hook writes to it.
        NodeChildProcess.execFileSync("mkfifo", [entered]);
        yield* command(["config", "core.hooksPath", path.dirname(hook)]);
        yield* fs.writeFileString(
          hook,
          `#!/bin/sh\nprintf keep > unsaved.txt\n: > "${entered}"\n${stopped === "cancelled" ? "sleep 20" : "exit 1"}\n`,
          { mode: 0o755 },
        );
        const fixture = makeLaunchFixture({ workspaceRoot: repo });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const sql = yield* SqlClient.SqlClient;
          const workspace = { type: "worktree", baseRef: "main", branch: "feature" } as const;
          const { threadId } = yield* launches.launch(
            launchInput({ command: "command:stopped", message: "Start", workspace }),
          );
          yield* fs.readFileString(entered);
          if (stopped === "cancelled") assert.isTrue(yield* tracker.cancel(threadId));
          const failed = yield* preparationSettled(threadId);
          yield* tracker.awaitWorkspaceRelease(threadId);
          yield* fs.remove(hook);
          // A killed server leaves its process ID and never marks the claim failed.
          if (stopped === "crashed")
            yield* sql`UPDATE worktree_launch_claims SET failed = 0, owner_pid = 2147483646`;
          const [old] = yield* sql<{ checkout: string }>`SELECT checkout
            FROM worktree_launch_claims WHERE ready = 0 AND bound = 0`;
          const blocks = (id: string, checkout: string | null) =>
            launchPending(sql, fs, path, id, checkout);
          assert.isFalse(yield* blocks(threadId, null));
          assert.isTrue(yield* blocks("thread:other", old!.checkout));

          yield* launches.retryPreparation({
            commandId: CommandId.make("command:stopped:retry"),
            threadId,
            runId: failed.runs[0]!.id,
          });
          yield* tracker.awaitWorkspaceRelease(threadId);
          const threads = yield* ThreadManagement.ThreadManagementService;
          const retried = yield* threads.getThreadProjection(threadId);
          assert.equal(retried.runs[0]?.status, "starting");
          assert.equal(retried.thread.branch, "feature-2");
          assert.notEqual(retried.thread.worktreePath, old!.checkout);
          assert.equal(yield* fs.readFileString(path.join(old!.checkout, "unsaved.txt")), "keep");
          assert.includeMembers(yield* git.listLocalBranchNames(repo), ["feature", "feature-2"]);
          assert.isFalse(yield* blocks(threadId, retried.thread.worktreePath));
          assert.isTrue(yield* blocks("thread:other", old!.checkout));

          // Once the user removes the old checkout, its name and folder are free again.
          yield* command(["worktree", "remove", "--force", old!.checkout]);
          yield* command(["branch", "-D", "feature"]);
          const reused = yield* launches.launch(
            launchInput({ command: "command:reuse", message: "Start", workspace }),
          );
          const settled = yield* preparationSettled(reused.threadId);
          assert.equal(settled.runs[0]?.status, "starting");
          assert.equal(settled.thread.worktreePath, old!.checkout);
          yield* tracker.awaitWorkspaceRelease(reused.threadId);
          assert.isEmpty(yield* sql`SELECT ticket FROM worktree_launch_claims`);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.timeout("60 seconds")),
    ),
);

it.live.each([
  // The agent already works in the worktree, so its packages must still finish installing.
  {
    name: "leaves a background setup script running",
    holdsAgent: false,
    expected: { phase: "done", script: "done" },
  },
  {
    name: "cancels a setup script the agent waits for",
    holdsAgent: true,
    expected: { phase: "cancelled", script: "skipped" },
  },
])("Stop $name", ({ holdsAgent, expected }) =>
  withGitRepo("launch-stop-setup-", ({ repo }) =>
    Effect.gen(function* () {
      const scriptStarted = yield* Deferred.make<void>();
      const scriptExited = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: ({ worktreePath }) =>
          Effect.succeed({
            status: "started" as const,
            scriptId: "install",
            scriptName: "Install",
            scriptCommand: "npm install",
            terminalId: "setup-install",
            cwd: worktreePath,
            async: !holdsAgent,
            completion: Deferred.succeed(scriptStarted, undefined).pipe(
              Effect.andThen(Deferred.await(scriptExited)),
              Effect.as({ exitCode: 0, durationMs: 0 }),
            ),
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { threadId, projection } = yield* launches.launch(
          launchInput({
            command: "command:launch:stop-setup",
            thread: "thread:stop-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* Deferred.await(scriptStarted);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const checkout = (yield* threads.getThreadProjection(threadId)).thread.worktreePath;
        assert.isNotNull(checkout);
        const unsaved = path.join(checkout!, "unsaved.txt");
        yield* fs.writeFileString(unsaved, "keep");
        if (!holdsAgent) {
          assert.equal((yield* preparationSettled(threadId)).runs[0]?.status, "starting");
        }
        yield* threads.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:stop-setup"),
          threadId,
          runId: projection.runs[0]!.id,
        });
        yield* threads.streamStoredEventsFrom({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              (event.payload.status === "interrupted" || event.payload.status === "cancelled"),
          ),
          Stream.runHead,
        );
        if (!holdsAgent) yield* Deferred.succeed(scriptExited, undefined);
        const setup = yield* tracker.stream({ threadId }).pipe(
          Stream.filter((snapshot) => snapshot !== null && snapshot.phase !== "running"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        yield* tracker.awaitWorkspaceRelease(threadId);
        const { thread } = yield* threads.getThreadProjection(threadId);
        assert.equal(thread.worktreePath, checkout);
        assert.equal(yield* fs.readFileString(unsaved), "keep");
        if (holdsAgent) {
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const releaseId = CommandId.make("command:launch:stop-setup:release");
          assert.isEmpty(yield* outbox.listByCommandId(releaseId));
        }
        assert.deepEqual(
          {
            phase: setup!.phase,
            script: setup!.stages.find((stage) => stage.id === "setup-script")!.status,
          },
          expected,
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

const launchInExistingTaskFolder = <E>(
  prefix: string,
  run: (folder: {
    readonly projectPath: string;
    readonly api: string;
    readonly branch: string;
    readonly current: (cwd: string) => Effect.Effect<string>;
  }) => Effect.Effect<
    void,
    E,
    ThreadLaunch.ThreadLaunchService | ThreadManagement.ThreadManagementService
  >,
) =>
  withGitRepo(prefix, ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({ operation: "launch-test", cwd: repo, args: ["clone", repo, "api"] });
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        serverSettings: { automaticNamingEnabled: true },
      });
      yield* Effect.gen(function* () {
        const folders = yield* TaskFolders.TaskFolders;
        const branch = "t3/aaaa1111";
        const plan = yield* folders.plan({ projectId });
        assert(plan !== null);
        const { taskFolder } = yield* folders.create({
          plan,
          branch,
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        const current = (cwd: string) =>
          git.execute({ operation: "launch-test", cwd, args: ["branch", "--show-current"] }).pipe(
            Effect.map(({ stdout }) => stdout.trim()),
            Effect.orDie,
          );
        yield* run({
          projectPath: taskFolder.projectPath,
          api: taskFolder.repositories[0]!.worktreePath,
          branch,
          current,
        });
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

it.live("an existing task folder moves every checkout and its threads to the new branch", () =>
  launchInExistingTaskFolder("launch-existing-folder-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const siblingId = ThreadId.make("thread:api-sibling");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("sibling:create"),
        threadId: siblingId,
        projectId,
        title: "API",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch,
        worktreePath: api,
        createdBy: "user",
        creationSource: "web",
      });
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-folder",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: projectPath, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(projectPath), "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(
        (yield* threads.getThreadProjection(siblingId)).thread.branch,
        "generated-branch",
      );
    }),
  ),
);

it.live("a thread on one checkout of a task folder renames only that checkout", () =>
  launchInExistingTaskFolder("launch-existing-nested-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-nested",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: api, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(yield* current(projectPath), branch);
    }),
  ),
);

// A chosen title needs no model, so it names the branch even with automatic naming off.
it.live.each([true, false])(
  "a chosen thread or task title names the branch without asking a model (automatic naming %s)",
  (automaticNamingEnabled) =>
    withGitRepo("launch-title-branch-", ({ repo }) =>
      Effect.gen(function* () {
        const assertUnchosen = (branch: string | null, generated: string) =>
          automaticNamingEnabled
            ? assert.equal(branch, generated)
            : assert.match(branch ?? "", /^t3\/[0-9a-f]{8}$/);
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const workspace = { type: "worktree", baseRef: "main" } as const;
        const launch = Effect.fnUntraced(function* (name: string, title: string) {
          const launched = yield* launches.launch({
            ...launchInput({
              command: `command:launch:${name}`,
              thread: `thread:${name}`,
              message: "Fix the login redirect",
              workspace,
            }),
            title,
            titleRenamed: true,
          });
          return yield* preparationSettled(launched.threadId);
        });
        const parent = yield* launch("first", "Expired sessions");
        assert.equal(parent.thread.branch, "t3/expired-sessions");
        assert.equal(
          (yield* launch("second", "Expired sessions")).thread.branch,
          "t3/expired-sessions-1",
        );
        // The start of the prompt was not chosen, so only automatic naming renames it.
        assertUnchosen(
          (yield* launch("prompt", "Fix the login")).thread.branch,
          "generated-branch",
        );

        const delegate = Effect.fnUntraced(function* (name: string, title?: string) {
          const run = parent.runs[0]!;
          const commandId = CommandId.make(`command:delegate:${name}`);
          const { storedEvents } = yield* threads.dispatch({
            type: "delegated_task.request",
            commandId,
            parentThreadId: parent.thread.id,
            parentRunId: run.id,
            parentNodeId: run.rootNodeId!,
            task: "Check how long a session lasts",
            ...(title === undefined ? {} : { title }),
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: workspace,
            createdBy: "agent",
            creationSource: "mcp",
          });
          const child = storedEvents.flatMap(({ event }) =>
            event.type === "run.created" ? [event.payload] : [],
          )[0]!;
          yield* launches.prepareRun({ commandId, threadId: child.threadId, runId: child.id });
          return (yield* preparationSettled(child.threadId)).thread.branch;
        });
        assert.equal(yield* delegate("titled", "Session length"), "t3/session-length");
        assertUnchosen(yield* delegate("untitled"), "generated-branch-1");
      }).pipe(
        Effect.provide(
          makeLaunchFixture({ workspaceRoot: repo, serverSettings: { automaticNamingEnabled } })
            .layer,
        ),
      ),
    ),
);

it.live("resending a stopped launch makes no checkout once its thread works elsewhere", () =>
  withGitRepo("launch-moved-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const command = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "launch-test", cwd: repo, args });
      const hooks = path.join(repo, ".git", "hooks");
      yield* fs.makeDirectory(hooks, { recursive: true });
      yield* command(["config", "core.hooksPath", hooks]);
      yield* fs.writeFileString(path.join(hooks, "post-checkout"), "#!/bin/sh\nexit 1\n", {
        mode: 0o755,
      });
      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const input = launchInput({
          command: "command:moved",
          thread: "thread:moved",
          workspace: { type: "worktree", baseRef: "main", branch: "feature" },
        });
        const { threadId } = yield* launches.launch(input);
        yield* tracker.awaitWorkspaceRelease(threadId);
        yield* fs.remove(path.join(hooks, "post-checkout"));
        const elsewhere = path.join(tmp, "elsewhere");
        yield* fs.makeDirectory(elsewhere);
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:moved:elsewhere"),
          threadId,
          worktreePath: elsewhere,
          branch: "other",
        });
        yield* launches.launch(input);
        yield* tracker.awaitWorkspaceRelease(threadId);
        assert.sameMembers(yield* git.listLocalBranchNames(repo), ["main", "feature"]);
        assert.equal((yield* threads.getThreadShell(threadId))?.worktreePath, elsewhere);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live.each([
  { committed: false, action: "move" },
  { committed: false, action: "delete" },
  { committed: true, action: "move" },
  { committed: true, action: "delete" },
])("repairs ready unbound attempts after reopen ($committed, $action)", ({ committed, action }) =>
  withGitRepo("unbound-claim-", ({ tmp: root, repo }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const checkout = path.join(root, "checkout");
      const databaseLayer = SqlitePersistence.layerFromPath(path.join(root, "statev2.sqlite")).pipe(
        Layer.provide(NodeServices.layer),
      );
      const harness = makeLaunchFixture({
        databaseLayer,
        workspaceRoot: repo,
        bindingFault: { committed, checkout },
      });
      const review = yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const sql = yield* SqlClient.SqlClient;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { threadId } = yield* launches.launch(
          launchInput({
            command: "command:unbound",
            thread: "thread:unbound",
            workspace: { type: "worktree", baseRef: "main", branch: "feature" },
          }),
        );
        yield* tracker.awaitWorkspaceRelease(threadId);
        assert.equal(
          (yield* threads.getThreadShell(threadId))?.worktreePath,
          committed ? checkout : null,
        );
        const [row] = yield* sql<{ launch_key: string; ticket: string }>`SELECT launch_key, ticket
        FROM worktree_launch_claims WHERE thread_id = ${threadId} AND ready = 1 AND bound = 0
          AND blocking = 1 AND failed = 1 AND identity IS NOT NULL`;
        assert.isDefined(row);
        if (action === "delete") {
          yield* threads.dispatch({
            type: "thread.delete",
            commandId: CommandId.make("command:delete"),
            threadId,
          });
        } else {
          const other = path.join(root, "other");
          yield* fs.makeDirectory(other);
          yield* threads.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("command:move"),
            threadId,
            worktreePath: other,
            branch: "other",
          });
        }
        return {
          threadId,
          checkout,
          launchKey: row!.launch_key,
          ticket: row!.ticket,
          decision: "acknowledge-unbound-repair" as const,
        };
      }).pipe(Effect.provide(harness.layer));
      const fresh = () => makeLaunchFixture({ databaseLayer, workspaceRoot: repo }).layer;
      yield* fs.writeFileString(path.join(checkout, ".env"), "preserve");
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        assert.isFalse(
          yield* launches.reconcileLaunch({ ...review, decision: "acknowledge-blocking-repair" }),
        );
        assert.isFalse(yield* launches.reconcileLaunch({ ...review, ticket: "stale" }));
        yield* sql`UPDATE worktree_launch_claims SET ready=0`;
        assert.isFalse(yield* launches.reconcileLaunch(review));
        yield* sql`UPDATE worktree_launch_claims SET ready=1, shell_pid=${process.pid}`;
        assert.isFalse(yield* launches.reconcileLaunch(review));
        yield* sql`UPDATE worktree_launch_claims SET shell_pid=NULL`;
        yield* fs.rename(checkout, checkout + ".old");
        yield* fs.makeDirectory(checkout);
        assert.isFalse(yield* launches.reconcileLaunch(review));
        yield* fs.rename(checkout, checkout + ".new");
        yield* fs.rename(checkout + ".old", checkout);
        assert.isTrue(yield* launches.reconcileLaunch(review));
        assert.isFalse(yield* launches.reconcileLaunch(review));
      }).pipe(Effect.provide(fresh()));
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.isEmpty(yield* sql`SELECT ticket FROM worktree_launch_claims`);
        assert.equal(yield* fs.readFileString(path.join(checkout, ".env")), "preserve");
      }).pipe(Effect.provide(fresh()));
    }).pipe(Effect.timeout("60 seconds")),
  ),
);

it.live("a custom generated branch name that is taken gets a free suffix", () =>
  withGitRepo("launch-custom-taken-", ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({
        operation: "launch-test",
        cwd: repo,
        args: ["branch", "generated-branch"],
      });
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        serverSettings: { automaticNamingEnabled: true, branchNamingMode: "custom" },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:custom-taken",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        const settled = yield* preparationSettled(launched.threadId);
        assert.equal(settled.runs[0]?.status, "starting");
        assert.equal(settled.thread.branch, "generated-branch-1");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("refuses a new worktree whose explicit branch already exists", () =>
  withGitRepo("launch-branch-exists-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
      const command = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "launch-test", cwd: repo, args });
      yield* command(["branch", "feature/idle"]);
      yield* command(["branch", temporaryBranch]);
      yield* command(["tag", "refs/heads/feature/tagged"]);
      yield* command(["worktree", "add", "-b", "feature/taken", `${tmp}/taken`]);

      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const check = (branch: string, baseRef = "main") =>
          launches
            .checkWorktreeBase({
              projectId,
              workspaceStrategy: { type: "worktree", baseRef, branch },
            })
            .pipe(
              Effect.match({
                onSuccess: () => [branch, "accepted"],
                onFailure: (error) => [branch, error._tag],
              }),
            );
        assert.deepEqual(
          yield* Effect.forEach(
            ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
            (branch) => check(branch),
          ),
          [
            ["feature/idle", "ThreadLaunchBranchExistsError"],
            ["feature/taken", "ThreadLaunchBranchExistsError"],
            [temporaryBranch, "ThreadLaunchBranchExistsError"],
            ["feature/fresh", "accepted"],
            ["feature/tagged", "accepted"],
          ],
        );
        assert.deepEqual(yield* check("feature/taken", ":/initial"), [
          "feature/taken",
          "ThreadLaunchBranchExistsError",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a worktree child of a thread at the root of a plain folder with more than 8 repositories gets a checkout",
  () =>
    withGitRepo("launch-child-many-repos-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: 9 }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: repositories.map((repository) => ({
            path: repository,
            name: path.basename(repository),
          })),
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-many-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            // delegate_task has no way to name repositories, so a parent at the project root
            // must still get a worktree child that holds some of them.
            const exit = yield* Effect.exit(
              launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
            assert.isTrue(Exit.isSuccess(exit), String(exit));
            assert.deepStrictEqual(
              Exit.isSuccess(exit) ? exit.value?.map((repository) => repository.path) : null,
              repositories,
            );
            // A layout command chooses its own checkouts from an empty selection.
            yield* fs.writeFileString(
              path.join(umbrella, "t3.json"),
              JSON.stringify({ worktreeLayout: { create: "true" } }),
            );
            assert.isUndefined(
              yield* launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live(
  "a worktree child of a root thread with more than 8 discovered repositories skips a broken one",
  () =>
    withGitRepo("launch-child-broken-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const count = 9;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: count }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        // Make one auto-discovered nested repository unable to create a worktree.
        yield* fs.writeFileString(path.join(repositories.at(-1)!, ".git", "worktrees"), "");
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-broken-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const taskFolders = yield* TaskFolders.TaskFolders;
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, taskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const childRepositories = yield* launches.childWorktreeRepositories({
              projectId,
              parentWorktreePath: null,
            });
            const launched = yield* launches.launch({
              ...launchInput({
                command: "launch:child-broken",
                thread: "thread:child-broken",
                message: "Start",
                workspace: {
                  type: "worktree",
                  baseRef: "HEAD",
                  // As delegate_task passes them for a parent at the project root.
                  ...(childRepositories === undefined
                    ? {}
                    : { repositories: childRepositories, discoveredOptional: true }),
                },
              }),
              createdBy: "agent",
              creationSource: "mcp",
            });
            const settled = yield* preparationSettled(launched.threadId);
            assert.equal(settled.runs[0]?.status, "starting");
            const worktreePath = settled.thread.worktreePath;
            assert(worktreePath !== null);
            const createdFolder = yield* taskFolders.find(worktreePath);
            assert.lengthOf(createdFolder?.repositories ?? [], count - 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("names the worktree branch from its prefix when automatic naming is off", () =>
  withGitRepo("launch-static-name-", ({ repo }) => {
    let generated = 0;
    const fixture = makeLaunchFixture({
      workspaceRoot: repo,
      generateBranchName: () =>
        Effect.sync(() => {
          generated += 1;
          return { branch: "generated-branch" };
        }),
      serverSettings: {
        automaticNamingEnabled: false,
        projectSettingsOverrides: {
          [projectId]: { branchNamingMode: "static", branchNamePrefix: "local" },
        },
      },
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:static-name",
          thread: "thread:static-name",
          message: "Fix the parser",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      const projection = yield* preparationSettled(launched.threadId);
      assert.equal(projection.runs[0]?.status, "starting");
      assert.match(projection.thread.branch ?? "", /^local\/[0-9a-f]{8}$/);
      assert.equal(generated, 0);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

const withRemoteRepo = <A, E>(
  run: (ctx: {
    readonly repo: string;
    readonly command: (args: ReadonlyArray<string>, cwd?: string) => Effect.Effect<string>;
    readonly commit: (message: string) => Effect.Effect<string>;
    readonly launchedHead: (baseRef: string) => Effect.Effect<string>;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  withGitRepo("launch-base-fallback-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const command = (args: ReadonlyArray<string>, cwd = repo) =>
        git.execute({ operation: "launch-test", cwd, args }).pipe(
          Effect.map((result) => result.stdout.trim()),
          Effect.orDie,
        );
      const commit = (message: string) =>
        command(["commit", "--allow-empty", "-m", message]).pipe(
          Effect.andThen(command(["rev-parse", "HEAD"])),
        );
      const launchedHead = (baseRef: string) =>
        Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const launched = yield* launches.launch(
            launchInput({
              command: "launch:base-fallback",
              thread: "thread:base-fallback",
              message: "Build the feature",
              workspace: { type: "worktree", baseRef, branch: "feature", startFromOrigin: true },
            }),
          );
          const projection = yield* preparationSettled(launched.threadId);
          assert.equal(projection.runs[0]?.status, "starting");
          return yield* command(["rev-parse", "HEAD"], projection.thread.worktreePath!);
        }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer), Effect.orDie);
      const remote = `${tmp}/remote.git`;
      yield* command(["branch", "-m", "beta"]);
      yield* command(["init", "--bare", "-b", "trunk", remote]);
      yield* command(["remote", "add", "origin", remote]);
      return yield* run({ repo, command, commit, launchedHead });
    }),
  );

it.live("re-bases a stored base that no longer exists on the remote default branch", () =>
  withRemoteRepo(({ command, commit, launchedHead }) =>
    Effect.gen(function* () {
      yield* command(["push", "-u", "origin", "beta"]);
      yield* command(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/beta"]);
      const remoteHead = yield* command(["rev-parse", "beta"]);
      yield* command(["checkout", "--detach"]);
      yield* commit("local only");
      // Tasks saved before the base followed the default branch still record "main".
      assert.equal(yield* launchedHead("main"), remoteHead);
    }),
  ),
);

it.live("asks the remote for its default branch when the clone has no record of it", () =>
  withRemoteRepo(({ command, commit, launchedHead }) =>
    Effect.gen(function* () {
      const trunk = yield* commit("trunk");
      yield* command(["push", "origin", "beta:trunk"]);
      yield* command(["update-ref", "-d", "refs/remotes/origin/trunk"]);
      yield* commit("feature work");
      assert.equal(yield* launchedHead("origin/HEAD"), trunk);
    }),
  ),
);

it.live("keeps a `:/` commit-search base instead of re-basing", () =>
  withRemoteRepo(({ commit, launchedHead }) =>
    Effect.gen(function* () {
      const searched = yield* commit("searched base");
      yield* commit("later work");
      assert.equal(yield* launchedHead(":/searched"), searched);
    }),
  ),
);

it.live("skips a stale tracking ref when the remote reports the base branch is gone", () =>
  withRemoteRepo(({ command, commit, launchedHead }) =>
    Effect.gen(function* () {
      const stale = yield* commit("stale point");
      const current = yield* commit("current work");
      // The deleted remote branch leaves its tracking ref (and origin/HEAD) behind.
      yield* command(["update-ref", "refs/remotes/origin/gone", stale]);
      yield* command(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone"]);
      assert.equal(yield* launchedHead("main"), current);
    }),
  ),
);

it.live("gives a layout command the base that replaced one that does not exist", () =>
  withRemoteRepo(({ repo, command }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* command(["push", "origin", "beta:trunk"]);
      const used = path.join(path.dirname(repo), "base");
      yield* fs.writeFileString(
        path.join(repo, "t3.json"),
        JSON.stringify({
          worktreeLayout: {
            create: `printf %s "$T3_WORKTREE_BASE" > "${used}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
          },
        }),
      );
      const layerTaskFolders = layerTaskFoldersWithGit({
        workspaceRoot: repo,
        trackedFolders: [],
        thread: null,
      }).pipe(
        Layer.provide(
          GitVcsDriver.layer.pipe(
            Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "t3-launch-layout-base-" })),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
        Layer.orDie,
      );
      yield* Effect.gen(function* () {
        yield* approveLayoutCommands;
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const launched = yield* launches.launch(
            launchInput({
              command: "launch:layout-base",
              thread: "thread:layout-base",
              message: "Start",
              workspace: {
                type: "worktree",
                baseRef: "origin/HEAD",
                branch: "feature/layout-base",
                startFromOrigin: true,
              },
            }),
          );
          yield* preparationSettled(launched.threadId);
          assert.equal(yield* fs.readFileString(used), "origin/trunk");
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(layerTaskFolders));
    }),
  ),
);
