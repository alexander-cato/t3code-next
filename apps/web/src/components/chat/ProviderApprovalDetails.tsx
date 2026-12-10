import {
  approvalDetailNeedsExpansion,
  approvalDetailPreview,
  type ApprovalDetailRow,
} from "@t3tools/client-runtime/state/thread-requests";
import { T } from "gt-react";
import { useState } from "react";
import { ApprovalText } from "./ApprovalText";

export function ProviderApprovalDetails({
  rows,
  missing,
}: {
  rows: ReadonlyArray<ApprovalDetailRow>;
  missing?: string | undefined;
}) {
  return (
    <div className="grid min-w-0 gap-2">
      {rows.map(({ label, code }) =>
        approvalDetailNeedsExpansion(code) ? (
          <ExpandableApprovalDetail key={label} label={label} code={code} />
        ) : (
          <div key={label} className="min-w-0">
            <div className="text-muted-foreground">{label}</div>
            <ApprovalText text={code} label={label} />
          </div>
        ),
      )}
      {missing ? <p className="text-muted-foreground">{missing}</p> : null}
    </div>
  );
}

function ExpandableApprovalDetail({ label, code }: ApprovalDetailRow) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details className="group min-w-0" onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary className="cursor-pointer rounded-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
        {label}{" "}
        <span className="underline">
          <T>Full text</T>
        </span>
        <code className="block font-mono text-foreground wrap-anywhere group-open:hidden">
          {approvalDetailPreview(code)}
        </code>
      </summary>
      {expanded ? <ApprovalText text={code} label={label} /> : null}
    </details>
  );
}
