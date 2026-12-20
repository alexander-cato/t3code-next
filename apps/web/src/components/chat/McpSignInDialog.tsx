import { T, useGT } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";

/** A step's outcome: the page to approve on (null: already signed in), or why it failed. */
export type McpSignInStep<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly message: string };

export interface McpSignInFlow {
  readonly server: string;
  readonly start: () => Promise<McpSignInStep<string | null>>;
  readonly complete: (callbackUrl: string) => Promise<McpSignInStep<unknown>>;
  /** Whether a browser on the agent's machine finished the sign-in without a pasted address. */
  readonly finishedInBrowser?: () => Promise<boolean>;
}

// The agent can take a few seconds to connect after its page says the sign-in worked.
const BROWSER_CHECKS = 5;
const BROWSER_CHECK_INTERVAL_MS = 2_000;

type SignIn =
  | { readonly phase: "starting" }
  | { readonly phase: "ready" | "finishing"; readonly url: string }
  | { readonly phase: "failed"; readonly url: string | null; readonly message: string };

/**
 * The paste-back sign-in for an MCP server: the user approves in a browser, then pastes the
 * address it lands on, which is often a localhost page on another machine. Callers decide who
 * signs in, the agent or T3.
 */
export function useMcpSignInDialog(options: McpSignInFlow | null) {
  const gt = useGT();
  const formId = useId();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const [signIn, setSignIn] = useState<SignIn | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  // Counts attempts, so a result that lands after a close or a restart changes nothing.
  const attempt = useRef(0);
  // A second thread may report the same failure while the browser is open.
  const [active, setActive] = useState<McpSignInFlow | null>(null);

  const close = () => {
    attempt.current += 1;
    setSignIn(null);
    setActive(null);
  };
  const done = (server: string) => {
    close();
    toastManager.add({ type: "success", title: gt`Signed in to ${{ server }}` });
  };
  const begin = async (next?: McpSignInFlow) => {
    // Another server's sign-in waits on its row rather than clearing this one's pasted address.
    if (active && next) return;
    const flow = active ?? next ?? options;
    if (!flow) return;
    const current = ++attempt.current;
    setActive(flow);
    setSignIn({ phase: "starting" });
    setCallbackUrl("");
    const result = await flow.start();
    if (current !== attempt.current) return;
    if (!result.ok) {
      setSignIn({ phase: "failed", url: null, message: result.message });
    } else if (result.value === null) {
      done(flow.server);
    } else {
      setSignIn({ phase: "ready", url: result.value });
    }
  };
  const finish = async (url: string) => {
    if (!active || callbackUrl.trim().length === 0) return;
    const current = attempt.current;
    setSignIn({ phase: "finishing", url });
    const result = await active.complete(callbackUrl.trim());
    if (current !== attempt.current) return;
    if (!result.ok) {
      setSignIn({ phase: "failed", url, message: result.message });
    } else {
      done(active.server);
    }
  };
  const url = signIn !== null && signIn.phase !== "starting" ? signIn.url : null;

  const checkBrowser = useEffectEvent(async () => {
    if (!active?.finishedInBrowser) return false;
    const current = attempt.current;
    const finished = await active.finishedInBrowser();
    if (finished && current === attempt.current) done(active.server);
    return finished;
  });
  const awaitsBrowser = url !== null && active?.finishedInBrowser !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- nothing reports a sign-in the browser finished, so coming back to the window asks
  useEffect(() => {
    if (!awaitsBrowser) return;
    let timer: number | undefined;
    let stopped = false;
    const check = async (left: number) => {
      if ((await checkBrowser()) || stopped || left <= 1) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void check(left - 1), BROWSER_CHECK_INTERVAL_MS);
    };
    const onFocus = () => {
      window.clearTimeout(timer);
      void check(BROWSER_CHECKS);
    };
    window.addEventListener("focus", onFocus);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [awaitsBrowser]);

  const dialog = active && (
    <Dialog
      open={signIn !== null}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt`Sign in to ${{ server: active.server }}`}</DialogTitle>
          <DialogDescription>
            <T>
              Approve access in your browser. It then opens a page that may not load: copy that
              page's address and paste it here.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {signIn?.phase === "starting" ? (
            <p className="text-sm text-muted-foreground">
              <T>Starting the sign-in…</T>
            </p>
          ) : null}
          {url !== null ? (
            <form
              id={formId}
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void finish(url);
              }}
            >
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void ensureLocalApi().shell.openExternal(url)}
                >
                  <ExternalLinkIcon aria-hidden />
                  <T>Open sign-in page</T>
                </Button>
                <Button variant="ghost" size="sm" onClick={() => copyToClipboard(url)}>
                  {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                  <T>Copy link</T>
                </Button>
              </div>
              <label className="grid gap-1.5 text-sm">
                <T>Address of the page your browser opened</T>
                <Input
                  // Browsers can hide `http://`, which the environment adds back.
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  value={callbackUrl}
                  maxLength={16_384}
                  disabled={signIn?.phase === "finishing"}
                  onChange={(event) => setCallbackUrl(event.target.value)}
                />
              </label>
            </form>
          ) : null}
          {signIn?.phase === "failed" ? (
            <p role="alert" className="mt-3 text-sm text-destructive-foreground">
              {signIn.message}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={close}>
            <T>Cancel</T>
          </Button>
          {url === null && signIn?.phase === "failed" ? (
            <Button onClick={() => void begin()}>
              <T>Try again</T>
            </Button>
          ) : (
            <Button
              type="submit"
              form={formId}
              disabled={
                url === null || signIn?.phase === "finishing" || callbackUrl.trim().length === 0
              }
            >
              <T>Finish sign-in</T>
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );

  return { begin, dialog };
}
