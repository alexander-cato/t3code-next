import { useGT } from "gt-react";
import { CircleXIcon, InfoIcon, TriangleAlertIcon } from "lucide-react";

import type { Problem } from "./monacoSupport";

function SeverityIcon(props: { readonly severity: Problem["severity"] }) {
  if (props.severity === "error")
    return <CircleXIcon className="size-3 shrink-0 text-destructive" />;
  if (props.severity === "warning") {
    return <TriangleAlertIcon className="size-3 shrink-0 text-warning" />;
  }
  return <InfoIcon className="size-3 shrink-0 text-info" />;
}

/** The open file's diagnostics; choosing one moves the cursor there. */
export function MonacoProblemsPanel(props: {
  readonly problems: ReadonlyArray<Problem>;
  readonly onSelect: (problem: Problem) => void;
}) {
  const gt = useGT();
  return (
    <div
      className="max-h-40 shrink-0 overflow-auto border-t py-0.5 text-xs"
      role="region"
      aria-label={gt("Problems")}
    >
      {props.problems.length === 0 ? (
        <p className="px-2 py-1 text-muted-foreground">{gt("No problems in this file")}</p>
      ) : (
        <ul>
          {props.problems.map((problem) => (
            <li
              key={`${problem.severity}:${problem.line}:${problem.column}:${problem.code}:${problem.message}`}
            >
              <button
                type="button"
                className="flex w-full items-start gap-2 px-2 py-0.5 text-start hover:bg-accent"
                onClick={() => props.onSelect(problem)}
              >
                <span className="mt-0.5">
                  <SeverityIcon severity={problem.severity} />
                </span>
                <span className="min-w-0 flex-1 break-words">{problem.message}</span>
                <span className="shrink-0 text-muted-foreground tabular-nums">
                  {problem.source
                    ? `${problem.source}${problem.code ? `(${problem.code})` : ""} `
                    : ""}
                  {`${problem.line}:${problem.column}`}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
