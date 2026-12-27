import { useGT } from "gt-react";
import { AppWindowIcon } from "lucide-react";

import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** Marks a chat whose agent can use a window on the user's Mac. Its composer has Stop. */
export function SidebarSharedWindowIcon({ app }: { readonly app: string | null }) {
  const gt = useGT();
  if (app === null) return null;
  const label = gt`Sharing ${{ app }}`;
  return (
    <SharedTooltipTrigger
      render={<span role="img" aria-label={label} className="inline-flex shrink-0 items-center" />}
      label={label}
    >
      <AppWindowIcon aria-hidden className="size-3 text-info-foreground" />
    </SharedTooltipTrigger>
  );
}
