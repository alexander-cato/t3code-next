import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as RcMap from "effect/RcMap";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as OrchestratorContext from "./OrchestratorContext.ts";
import { briefPrompt } from "./orchestratorPrompt.ts";
import { chatState, OrchestratorStore } from "./OrchestratorStore.ts";
import { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorBrief, OrchestratorError } from "@t3tools/contracts/orchestrators";
import { ProjectId } from "@t3tools/contracts/baseSchemas";

const OPEN_CHATS = 20;
const FINISHED_CHATS = 12;
const CHECK_INTERVAL = Duration.seconds(20);
/** Between two briefs of a project someone keeps open, however much happens in it. */
const WRITE_INTERVAL = Duration.minutes(15);

const clip = (text: string, length: number) =>
  text.length <= length ? text : `${text.slice(0, length)}…`;

/** Links the chats a brief cites as `[C1]`, so it can only name chats it was given. */
export const linkCitedChats = (
  brief: string,
  chats: ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id" | "title">>,
) =>
  brief
    .replaceAll(/(\s?)\[(C\d+(?:, ?C\d+)*)\](?!\()/g, (_, space: string, cited: string) => {
      const links = cited.split(",").flatMap((code) => {
        const chat = chats[Number(code.trim().slice(1)) - 1];
        return chat === undefined
          ? []
          : [formatThreadLink({ environmentId: null, threadId: chat.id }, chat.title)];
      });
      return links.length === 0 ? "" : `${space}${links.join(", ")}`;
    })
    .trim();

export class OrchestratorBriefs extends Context.Service<
  OrchestratorBriefs,
  {
    /** The last brief at once, then new ones as the project's chats change while it is watched. */
    readonly watch: (projectId: ProjectId) => Stream.Stream<OrchestratorBrief, OrchestratorError>;
  }
>()("t3/orchestrators/OrchestratorBriefs") {}

/** What a brief reads, and the model call that writes it. */
export interface BriefDependencies {
  readonly store: Pick<
    OrchestratorStore["Service"],
    "directory" | "listedAgents" | "orchestrators" | "projectChats"
  >;
  readonly threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    "getThreadRecords" | "getThreadShell"
  >;
  readonly projects: Pick<ProjectService.ProjectService["Service"], "getById">;
  readonly textGeneration: Pick<TextGeneration.TextGeneration["Service"], "generateBrief">;
}

export const make = Effect.fnUntraced(function* ({
  store,
  threads,
  projects,
  textGeneration,
}: BriefDependencies) {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const { generateBrief } = textGeneration;
  if (generateBrief === undefined) return yield* Effect.die("Text generation writes briefs.");

  const readChats = Effect.fnUntraced(function* (projectId: ProjectId) {
    const own = (yield* store.orchestrators).find((row) => row.projectId === projectId);
    const ids = new Set([
      ...(yield* store.projectChats(projectId, false, OPEN_CHATS)),
      // Agents it runs in other projects.
      ...(yield* store.listedAgents)
        .filter((agent) => agent.orchestratorThreadId === own?.threadId && !agent.settled)
        .slice(0, OPEN_CHATS)
        .map((agent) => agent.threadId),
      ...(yield* store.projectChats(projectId, true, FINISHED_CHATS)),
    ]);
    const shells = yield* Effect.forEach(ids, (id) => threads.getThreadShell(id));
    return shells.filter((shell) => shell !== null);
  });

  const describe = Effect.fnUntraced(function* (
    shell: OrchestrationV2ThreadShell,
    index: number,
    now: number,
  ) {
    const { turnItems } =
      shell.latestRunId === null
        ? { turnItems: [] }
        : yield* threads.getThreadRecords(shell.id, ["turnItems"], {
            turnItemRunIds: [shell.latestRunId],
            turnItemTypes: ["user_message", "assistant_message"],
          });
    const said = (type: "user_message" | "assistant_message") =>
      turnItems
        .flatMap((item) => (item.type === type ? [item.text.trim()] : []))
        .findLast((text) => text !== "") ?? "";
    // Settling an old chat, which also happens by itself, updates it without any new activity.
    const activeAt = shell.latestRunCompletedAt ?? shell.settledAt ?? shell.updatedAt;
    const hours = (now - DateTime.toEpochMillis(activeAt)) / 3_600_000;
    return {
      chat: `C${index + 1}`,
      title: shell.title,
      state:
        shell.settledOverride === "settled"
          ? "closed: by the user, or by itself after days without activity"
          : chatState(shell),
      lastActive:
        hours < 48 ? `${Math.round(hours)} hours ago` : `${Math.round(hours / 24)} days ago`,
      lastRequest: clip(said("user_message"), 400),
      lastReply: clip(said("assistant_message"), 900),
      pullRequests: visibleThreadPullRequests(shell.pullRequests ?? []).map(
        ({ number, snapshot }) =>
          snapshot === null
            ? `#${number}`
            : `#${number} ${snapshot.title} (${snapshot.isDraft ? "draft" : snapshot.state})`,
      ),
    };
  });

  const write = Effect.fn("OrchestratorBriefs.write")(function* (
    projectId: ProjectId,
    chats: ReadonlyArray<OrchestrationV2ThreadShell>,
  ) {
    const project = yield* projects.getById(projectId);
    if (Option.isNone(project)) return null;
    const { settings } = resolveProjectSettings(
      yield* serverSettings.getSettings,
      projectId,
      project.value,
    );
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const notes = yield* OrchestratorContext.readFile(store.directory(projectId), "notes.md").pipe(
      Effect.map((file) => clip(file.text, 4_000)),
      Effect.orElseSucceed(() => ""),
      Effect.provide(files),
    );
    const described = yield* Effect.forEach(chats, (chat, index) => describe(chat, index, now));
    // The chats are all it needs, so it gets no checkout to read.
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-brief-" });
    const brief = yield* generateBrief({
      cwd,
      projectId,
      modelSelection: settings.textGenerationModelSelection,
      prompt: briefPrompt(project.value.title, notes, described),
    });
    return linkCitedChats(brief, chats) || null;
  }, Effect.scoped);

  const watched = yield* RcMap.make({
    // Long enough for a brief to finish after a quick look.
    idleTimeToLive: "2 minutes",
    lookup: Effect.fnUntraced(function* (projectId: ProjectId) {
      const [saved] = yield* sql<{
        readonly text: string;
        readonly fingerprint: string;
        readonly updatedAt: string;
      }>`
        SELECT text, fingerprint, updated_at AS updatedAt
        FROM orchestrator_briefs WHERE project_id = ${projectId}
      `.pipe(Effect.orDie);
      let fingerprint = saved?.fingerprint;
      // Reopening a project or restarting the server must not reset its generation budget.
      let nextWriteAt = saved ? Date.parse(saved.updatedAt) + Duration.toMillis(WRITE_INTERVAL) : 0;
      const state = yield* SubscriptionRef.make<OrchestratorBrief>({
        text: saved?.text ?? null,
        updatedAt: saved?.updatedAt ?? null,
        status: "current",
      });
      const setStatus = (status: OrchestratorBrief["status"]) =>
        SubscriptionRef.update(state, (brief) => ({ ...brief, status }));

      const refresh = Effect.gen(function* () {
        const remaining = nextWriteAt - DateTime.toEpochMillis(yield* DateTime.now);
        if (remaining > 0) return Duration.millis(remaining);
        const chats = yield* readChats(projectId);
        const next = OrchestratorContext.digest(
          // oxlint-disable-next-line effecttsgo/global-json-in-effect -- plain strings.
          JSON.stringify(
            chats
              .map((chat) => [
                chat.id,
                chat.title,
                chat.settledOverride,
                chat.latestRunId,
                chatState(chat),
                (chat.pullRequests ?? []).map(({ url, snapshot }) => [url, snapshot?.state]),
              ])
              // Working chats keep swapping places, which is no news.
              .toSorted(([a], [b]) => (String(a) < String(b) ? -1 : 1)),
          ),
        );
        if (chats.length === 0 || next === fingerprint) return CHECK_INTERVAL;
        yield* setStatus("updating");
        const text = yield* write(projectId, chats);
        if (text === null) {
          yield* setStatus("failed");
          return WRITE_INTERVAL;
        }
        const updatedAt = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT OR REPLACE INTO orchestrator_briefs (project_id, text, fingerprint, updated_at)
          VALUES (${projectId}, ${text}, ${next}, ${updatedAt})
        `;
        fingerprint = next;
        nextWriteAt = Date.parse(updatedAt) + Duration.toMillis(WRITE_INTERVAL);
        yield* SubscriptionRef.set(state, { text, updatedAt, status: "current" });
        return WRITE_INTERVAL;
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not write a project brief", { projectId, cause }).pipe(
            Effect.andThen(setStatus("failed")),
            Effect.as(WRITE_INTERVAL),
          ),
        ),
      );
      yield* refresh.pipe(
        Effect.flatMap((wait) => Effect.sleep(wait)),
        Effect.forever,
        Effect.forkScoped,
      );
      return state;
    }),
  });

  return OrchestratorBriefs.of({
    watch: (projectId) =>
      Stream.unwrap(RcMap.get(watched, projectId).pipe(Effect.map(SubscriptionRef.changes))),
  });
});

export const layer = Layer.effect(
  OrchestratorBriefs,
  Effect.gen(function* () {
    return yield* make({
      store: yield* OrchestratorStore,
      threads: yield* ThreadManagement.ThreadManagementService,
      projects: yield* ProjectService.ProjectService,
      textGeneration: yield* TextGeneration.TextGeneration,
    });
  }),
);
