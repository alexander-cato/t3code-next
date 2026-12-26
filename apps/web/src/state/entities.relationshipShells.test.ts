import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it, vi } from "vite-plus/test";
import { remoteSubagentTitlesAtom, selectThreadRelationshipShells } from "./entities";
import { orchestrationEnvironment } from "./orchestration";
import { environmentPresentations } from "./presentation";
import { environmentThreadShells } from "./threads";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

const shell = (id: string, parentThreadId: string | null = null) =>
  ({
    id,
    forkedFrom: null,
    lineage: { parentThreadId, relationshipToParent: parentThreadId === null ? null : "fork" },
  }) as unknown as OrchestrationV2ThreadShell;

const threadId = "current" as OrchestrationV2ThreadShell["id"];

it("batches missing children per environment and retains only confirmed absence offline", () => {
  const first = EnvironmentId.make("first");
  const second = EnvironmentId.make("second");
  const shared = ThreadId.make("shared");
  const other = ThreadId.make("other");
  const keys = [
    threadKey({ environmentId: first, threadId: shared }),
    threadKey({ environmentId: first, threadId: other }),
    threadKey({ environmentId: second, threadId: shared }),
  ];
  const phase = Atom.make<"connected" | undefined>("connected");
  const reply = Atom.make(AsyncResult.success<Record<string, string>>({ other: "Other" }));
  using _shell = vi
    .spyOn(environmentThreadShells, "quietThreadShellAtom")
    .mockReturnValue(Atom.make(null));
  using _phase = vi.spyOn(environmentPresentations, "connectionPhaseAtom").mockReturnValue(phase);
  using lookup = vi
    .spyOn(orchestrationEnvironment, "threadTitles")
    .mockImplementation(({ environmentId }) =>
      environmentId === first ? reply : Atom.make(AsyncResult.success({ shared: "Second" })),
    );
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const titles = remoteSubagentTitlesAtom(JSON.stringify(keys));
  expect([...registry.get(titles).values()]).toEqual([null, "Other", "Second"]);
  expect(lookup.mock.calls).toEqual([
    [{ environmentId: first, input: { threadIds: [shared, other] } }],
    [{ environmentId: second, input: { threadIds: [shared] } }],
  ]);
  registry.set(phase, undefined);
  const reopened = remoteSubagentTitlesAtom(JSON.stringify(keys.toReversed()));
  expect([...registry.get(reopened).values()]).toEqual([undefined, undefined, null]);
  expect(lookup).toHaveBeenCalledTimes(2);
  registry.set(reply, AsyncResult.success({ shared: "Restored", other: "Other" }));
  registry.set(phase, "connected");
  expect(registry.get(reopened).get(keys[0]!)).toBe("Restored");
  registry.set(phase, undefined);
  expect(registry.get(reopened).get(keys[0]!)).toBeUndefined();
});

describe("selectThreadRelationshipShells", () => {
  it("keeps the thread, its parent, its children and the threads its projection names", () => {
    const threads = [
      shell("current", "parent"),
      shell("parent"),
      shell("child", "current"),
      shell("subagent-child"),
      shell("workflow-member"),
      shell("transfer-source"),
      shell("unrelated"),
      shell("grandchild", "child"),
    ];
    const projection = {
      thread: threads[0],
      subagents: [
        {
          childThreadId: "subagent-child",
          workflow: { agents: [{ childThreadId: "workflow-member" }, {}] },
        },
        { childThreadId: null },
      ],
      contextTransfers: [{ sourceThreadId: "transfer-source", targetThreadId: "current" }],
    } as unknown as Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "subagents" | "contextTransfers"
    >;

    expect(
      selectThreadRelationshipShells(threadId, projection, threads).map((thread) => thread.id),
    ).toEqual([
      "current",
      "parent",
      "child",
      "subagent-child",
      "workflow-member",
      "transfer-source",
    ]);
  });
});
