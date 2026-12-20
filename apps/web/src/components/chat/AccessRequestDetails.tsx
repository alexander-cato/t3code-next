import type { accessRequestView } from "@t3tools/client-runtime/state/thread-requests";
import { ApprovalText } from "./ApprovalText";

/** One call an agent may make above its chat's access: the question, then every value it carries. */
export function AccessRequestDetails({
  view,
}: {
  view: NonNullable<ReturnType<typeof accessRequestView>>;
}) {
  return (
    <div className="grid min-w-0 gap-2" data-approval-detail="access-request">
      <p className="min-w-0 text-foreground select-text! wrap-anywhere">{view.question}</p>
      {view.rows.map(({ label, name, code }, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- rows never reorder and two may read alike
        <div key={index} className="min-w-0">
          <div className="text-muted-foreground wrap-anywhere">
            {label}
            {name === undefined ? null : <span className="ms-2 text-foreground">{name}</span>}
          </div>
          <ApprovalText text={code} label={label} />
        </div>
      ))}
      <p className="text-muted-foreground">{view.note}</p>
    </div>
  );
}
