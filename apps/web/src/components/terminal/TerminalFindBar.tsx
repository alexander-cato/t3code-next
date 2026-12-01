import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useGT } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, XIcon } from "lucide-react";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { cn } from "~/lib/utils";
import { formatThreadFindCount } from "../chat/threadFind";
import {
  initialTerminalMatchIndex,
  stepTerminalMatchIndex,
  TERMINAL_FIND_MATCH_LIMIT,
  type TerminalFindMatch,
} from "~/terminal/ghostty/find";
import type { GhosttyTerminalSurface } from "~/terminal/ghostty/surface";

interface TerminalFindBarProps {
  /** Bumped by each find shortcut, so an open bar refocuses and reselects its query. */
  readonly focusRequestId: number;
  readonly readSurface: () => GhosttyTerminalSurface | null;
  readonly isFindShortcut: (event: globalThis.KeyboardEvent) => boolean;
  readonly onClose: () => void;
}

export function TerminalFindBar(props: TerminalFindBarProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  // The surface is searched on demand, so the active match lives outside React state.
  const activeMatchRef = useRef<TerminalFindMatch | null>(null);
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<{ index: number; total: number } | null>(null);
  const gt = useGT();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses and selects the input DOM node when the bar opens or a find shortcut fires
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Each find shortcut bumps the request id, so an already-open bar refocuses and reselects its query.
    props.focusRequestId,
  ]);

  const search = (nextQuery: string, direction: 0 | 1 | -1) => {
    const surface = props.readSurface();
    if (!surface || nextQuery.length === 0) {
      activeMatchRef.current = null;
      setResult(null);
      return;
    }
    // Re-read on every step: output may have moved or replaced the earlier matches.
    const matches = surface.findMatches(nextQuery);
    const index =
      direction === 0
        ? initialTerminalMatchIndex(matches, surface.viewportTopRow())
        : stepTerminalMatchIndex(matches, activeMatchRef.current, direction);
    const match = matches[index] ?? null;
    activeMatchRef.current = match;
    if (match) surface.revealFindMatch(match);
    setResult({ index, total: matches.length });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (props.isFindShortcut(event.nativeEvent)) {
      event.preventDefault();
      event.stopPropagation();
      inputRef.current?.select();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      props.onClose();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      search(query, event.shiftKey ? -1 : 1);
    }
  };

  const total = result?.total ?? 0;
  const noResults = result !== null && total === 0;
  const label =
    result === null
      ? ""
      : `${formatThreadFindCount(result.index, total)}${total >= TERMINAL_FIND_MATCH_LIMIT ? "+" : ""}`;

  return (
    <div
      data-terminal-find-bar
      className="absolute top-[var(--terminal-find-top,0.5rem)] right-2 z-10 w-[min(20rem,calc(100%-1rem))] transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none"
    >
      <InputGroup
        variant="popover"
        size="lg"
        onContextMenu={(event) => event.stopPropagation()}
        role="search"
        aria-label={gt("Find in terminal")}
        className="w-full"
      >
        <InputGroupInput
          ref={inputRef}
          type="search"
          size="sm"
          value={query}
          aria-label={gt("Find in terminal")}
          placeholder={gt("Find in terminal")}
          maxLength={200}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => {
            setQuery(event.target.value);
            search(event.target.value, 0);
          }}
          onKeyDown={handleKeyDown}
        />
        <InputGroupAddon align="inline-end" inset="pill">
          <span aria-live="polite" className="sr-only">
            {label}
          </span>
          <span
            aria-hidden
            className={cn(
              "min-w-10 text-center text-xs tabular-nums",
              noResults ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {label}
          </span>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Previous match")}
            disabled={total === 0}
            onClick={() => search(query, -1)}
          >
            <ChevronUpIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Next match")}
            disabled={total === 0}
            onClick={() => search(query, 1)}
          >
            <ChevronDownIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Close find")}
            onClick={props.onClose}
          >
            <XIcon />
          </Button>
        </InputGroupAddon>
      </InputGroup>
    </div>
  );
}
