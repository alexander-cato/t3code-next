import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  TERMINAL_CHAT_HANDOFF_ID,
  TERMINAL_CLI_ID_PREFIX,
  type TerminalLaunchAgentInput,
} from "@t3tools/contracts/terminal";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react";
import { SquareTerminalIcon } from "lucide-react";
import { useId, useState } from "react";
import { readRightPanelSheetLayout } from "~/hooks/useRightPanelSheetLayout";
import { revealThreadTerminal } from "~/lib/revealThreadTerminal";
import { randomUUID } from "~/lib/utils";
import { useEnvironmentScope } from "~/state/session";
import { terminalEnvironment } from "~/state/terminal";
import { useKnownTerminalSessions } from "~/state/terminalSessions";
import { threadPopoutWindow } from "~/threadPopoutStore";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Textarea } from "../ui/textarea";

export function CliAgentLauncher({
  threadRef,
  canResume,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly canResume: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, threadId } = threadRef;
  const executableId = useId();
  const argsId = useId();
  const canOperateThread = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const sessions = useKnownTerminalSessions({ environmentId, threadId });
  const cliIsOpen = sessions?.some(
    (session) =>
      session.target.terminalId === TERMINAL_CHAT_HANDOFF_ID &&
      (session.state.status === "running" || session.state.status === "starting"),
  );
  const launch = useAtomCommand(terminalEnvironment.launchAgent, "launch CLI agent");
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [executable, setExecutable] = useState("");
  const [args, setArgs] = useState("");

  // A popped-out thread draws its drawer and panel in its own window.
  const reveal = (terminalId: string) =>
    revealThreadTerminal(threadRef, terminalId, {
      sheetLayout: readRightPanelSheetLayout(threadPopoutWindow(threadRef) ?? window),
    });

  const start = async (agent: TerminalLaunchAgentInput["agent"]) => {
    if (pending) return;
    if (agent.type === "resume" && cliIsOpen) {
      setOpen(false);
      reveal(TERMINAL_CHAT_HANDOFF_ID);
      return;
    }
    setError(null);
    setPending(true);
    const result = await launch({
      environmentId,
      input: { threadId, terminalId: `${TERMINAL_CLI_ID_PREFIX}${randomUUID()}`, agent },
    }).finally(() => setPending(false));
    if (result._tag === "Success") {
      setOpen(false);
      reveal(result.value.terminalId);
    } else if (!isAtomCommandInterrupted(result)) {
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          gt`Could not launch the CLI agent.`,
      );
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setError(null);
      }}
    >
      <DialogTrigger
        render={
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`CLI agents`}
            title={gt`CLI agents`}
          />
        }
      >
        <SquareTerminalIcon />
      </DialogTrigger>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>CLI agents</T>
          </DialogTitle>
          <DialogDescription>
            <T>Run a command installed on this environment in the thread's terminal.</T>
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!executable.trim()) return;
            void start({
              type: "command",
              executable: executable.trim(),
              args: args ? args.split("\n") : [],
            });
          }}
        >
          <DialogPanel>
            {canOperateThread && (canResume || cliIsOpen) ? (
              <div className="space-y-2">
                <Button
                  variant="outline"
                  disabled={pending}
                  onClick={() => void start({ type: "resume" })}
                >
                  {cliIsOpen ? gt`Show CLI session` : gt`Continue this chat in Claude Code`}
                </Button>
                <p className="text-sm text-muted-foreground">
                  <T>
                    Exit Claude Code to resume here. It uses its own permission settings and keeps
                    its turns in terminal history.
                  </T>
                </p>
              </div>
            ) : null}
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
            <div className="space-y-2">
              <Label htmlFor={executableId}>
                <T>Executable</T>
              </Label>
              <Input
                id={executableId}
                value={executable}
                onChange={(event) => setExecutable(event.target.value)}
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor={argsId}>
                <T>Arguments (one per line)</T>
              </Label>
              <Textarea
                id={argsId}
                rows={3}
                value={args}
                onChange={(event) => setArgs(event.target.value)}
              />
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button type="submit" disabled={pending || !executable.trim()}>
              <T>Launch CLI agent</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
