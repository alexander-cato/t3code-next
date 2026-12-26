import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CalendarClockIcon,
  ChartNoAxesColumnIcon,
  Columns3Icon,
  InboxIcon,
  CommandIcon,
  MessageSquareIcon,
  SettingsIcon,
} from "lucide-react";
import type { DesktopAppStageLabel } from "@t3tools/contracts/ipc";
import { type ReactNode, memo, useState } from "react";
import { part, plural, useGT } from "gt-react";
import { Link, useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { isHomeDraftOpen } from "../../homeDraft";
import { shortcutLabelForCommand } from "../../keybindings";
import {
  navigateHistory,
  useCanNavigateHistory,
  type HistoryDirection,
} from "../../navigationHistory";
import { hasMcpFailuresAtom } from "../../state/presentation";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { withoutAssistantCitationHash } from "../../lib/assistantCitationNavigation";
import { cn } from "../../lib/utils";
import { useIssuesSupported, usePullRequestsSupported } from "../../state/environments";
import { APP_BASE_NAME } from "../../branding";
import {
  resolveEnvironmentIdentificationPillLabel,
  resolveSidebarStageBackdropVariant,
  SidebarStageBackdrop,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import { Badge } from "../ui/badge";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Button } from "../ui/button";
import {
  SidebarFooter,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebarMobile,
} from "../ui/sidebar";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { readIssueListPreferences } from "../issue/issueListPreferences";
import { IssueGlyph } from "../issue/issuePresentation";
import { useSidebarNeedsYouCount } from "../inbox/useNeedsYouInbox";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";
import { SidebarUpdateArchitectureWarning, SidebarUpdatePill } from "./SidebarUpdatePill";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { observeResize } from "~/lib/observeResize";
import { openCommandPalette } from "~/commandPaletteBus";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export const SidebarChromeHeader = memo(function SidebarChromeHeader({
  isElectron,
}: {
  isElectron: boolean;
}) {
  const stageLabel = useEnvironmentStageLabel();
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const gt = useGT();
  const backdropVariant = resolveSidebarStageBackdropVariant(
    stageLabel,
    environmentIdentificationMode,
  );
  const pillLabel =
    environmentIdentificationMode === "pill"
      ? resolveEnvironmentIdentificationPillLabel(stageLabel)
      : null;

  return (
    <div
      className={cn(
        "relative flex h-[var(--workspace-topbar-height)] shrink-0 flex-row items-center gap-2 pr-3",
        isElectron && "drag-region",
      )}
    >
      {backdropVariant ? <SidebarStageBackdrop variant={backdropVariant} /> : null}
      <div className="relative top-[calc(var(--workspace-controls-top)-env(safe-area-inset-top))] z-10 ml-[calc(var(--workspace-controls-left)-env(safe-area-inset-left))] flex shrink-0 items-center md:hidden">
        <SidebarTrigger
          variant={backdropVariant ? "media-navigation" : "ghost"}
          className="relative top-auto translate-y-0"
          aria-label={gt`Toggle main sidebar`}
        />
      </div>
      <div className="relative z-10 flex h-8 min-w-0 flex-1 flex-wrap content-start items-center gap-x-2 overflow-hidden py-0.5">
        <div className="flex shrink-0 items-center gap-1">
          <SidebarBrand onBackdrop={backdropVariant !== null} />
          {isElectron ? (
            <div className="hidden items-center md:flex">
              <HistoryNavigationButton direction="back" onBackdrop={backdropVariant !== null} />
              <HistoryNavigationButton direction="forward" onBackdrop={backdropVariant !== null} />
            </div>
          ) : null}
        </div>
        {pillLabel ? (
          <div className="ml-1 flex h-7 items-center">
            <EnvironmentStagePill label={pillLabel} />
          </div>
        ) : null}
      </div>
      <div className="relative z-10 flex shrink-0 items-center">
        <SidebarCommandPaletteButton onBackdrop={backdropVariant !== null} />
      </div>
    </div>
  );
});

/** On a macOS fork build, the pill switches to the other fork build installed beside it. */
function EnvironmentStagePill({ label }: { label: string }) {
  const gt = useGT();
  // undefined while the desktop host looks for the other build.
  const [target, setTarget] = useState<DesktopAppStageLabel | null | undefined>(undefined);
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  const pill = (
    <Badge data-environment-identification="pill" size="sm" variant="secondary">
      {label}
    </Badge>
  );
  if (!bridge?.getForkBuildSwitchTarget || !bridge.switchForkBuild) return pill;
  const { getForkBuildSwitchTarget, switchForkBuild } = bridge;
  return (
    <Menu
      onOpenChange={(open) => {
        if (!open) return;
        setTarget(undefined);
        void getForkBuildSwitchTarget().then(setTarget, () => setTarget(null));
      }}
    >
      <MenuTrigger
        render={
          <Badge
            render={<button type="button" />}
            data-environment-identification="pill"
            size="sm"
            variant="secondary"
          />
        }
      >
        {label}
      </MenuTrigger>
      <MenuPopup side="bottom" align="start">
        {target ? (
          <MenuItem onClick={() => void switchForkBuild()}>
            {gt`Switch to ${{ build: target }}`}
          </MenuItem>
        ) : (
          <MenuItem disabled>
            {target === undefined
              ? gt`Looking for other builds…`
              : gt`No other ${{ app: APP_BASE_NAME }} build in this app's folder`}
          </MenuItem>
        )}
      </MenuPopup>
    </Menu>
  );
}

export function SidebarBrandWidthProbe({
  isElectron,
  onWidthChange,
}: {
  isElectron: boolean;
  onWidthChange: (width: number) => void;
}) {
  const observeWidth = (probe: HTMLDivElement) => {
    return observeResize(probe, ([entry]) => {
      if (entry) onWidthChange(entry.borderBoxSize[0]?.inlineSize ?? probe.offsetWidth);
    });
  };

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none invisible fixed top-0 left-0 flex w-max border-r border-transparent pr-3"
      ref={observeWidth}
    >
      <div className="ml-[var(--workspace-titlebar-content-left)] flex gap-1">
        <SidebarBrandMark />
        {isElectron ? <div className="w-[calc(2*var(--workspace-titlebar-control-size))]" /> : null}
      </div>
    </div>
  );
}

function HistoryNavigationButton({
  direction,
  onBackdrop,
}: {
  direction: HistoryDirection;
  onBackdrop: boolean;
}) {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const enabled = useCanNavigateHistory(direction);
  const gt = useGT();
  const label = direction === "back" ? gt`Go back` : gt`Go forward`;
  const shortcutLabel = shortcutLabelForCommand(
    keybindings,
    direction === "back" ? "navigation.back" : "navigation.forward",
  );
  const Icon = direction === "back" ? ArrowLeftIcon : ArrowRightIcon;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          aria-label={label}
          className={cn(
            "[-webkit-app-region:no-drag]",
            onBackdrop && "relative top-auto translate-y-0",
          )}
          disabled={!enabled}
          onClick={() => navigateHistory(direction)}
          size="icon-sm"
          variant={onBackdrop ? "media-navigation" : "ghost"}
        />
      }
      label={
        <>
          {label}
          {shortcutLabel ? ` (${shortcutLabel})` : ""}
        </>
      }
      side="bottom"
    >
      <Icon className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

function SidebarCommandPaletteButton({ onBackdrop }: { onBackdrop: boolean }) {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const gt = useGT();
  const label = gt`Command palette`;
  const shortcutLabel = shortcutLabelForCommand(keybindings, "commandPalette.toggle");
  return (
    <SharedTooltipTrigger
      render={
        <Button
          aria-label={label}
          className={cn(
            "[-webkit-app-region:no-drag]",
            onBackdrop && "relative top-auto translate-y-0",
          )}
          onClick={() => openCommandPalette({ query: "" })}
          size="icon-sm"
          variant={onBackdrop ? "media-navigation" : "ghost"}
        />
      }
      label={
        <>
          {label}
          {shortcutLabel ? ` (${shortcutLabel})` : ""}
        </>
      }
      side="bottom"
    >
      <CommandIcon className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

function SidebarBrand({ onBackdrop }: { onBackdrop: boolean }) {
  const gt = useGT();
  const router = useRouter();
  return (
    <Link
      aria-label={gt`${{ app: APP_BASE_NAME }} home`}
      className={cn(
        "relative z-10 ml-[var(--workspace-titlebar-content-left)] hidden h-7 w-fit min-w-0 shrink-0 items-center overflow-hidden rounded-md outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset md:flex",
        onBackdrop ? "text-white" : "text-foreground",
      )}
      onClick={(event) => {
        // Modified clicks open another tab or window.
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        // Home would replace itself with this same draft, leaving a duplicate Back stop.
        if (isHomeDraftOpen(router)) event.preventDefault();
      }}
      to="/"
    >
      <SidebarBrandMark />
    </Link>
  );
}

function SidebarBrandMark() {
  return <span className="truncate text-sm font-medium tracking-tight">{APP_BASE_NAME}</span>;
}

const NON_THREAD_DESTINATION_PATHS = new Set([
  "/inbox",
  "/kanban",
  "/pull-requests",
  "/issues",
  "/scheduled-tasks",
  "/usage",
]);

function isThreadsDestinationPath(pathname: string): boolean {
  return (
    !NON_THREAD_DESTINATION_PATHS.has(pathname) &&
    pathname !== "/settings" &&
    !pathname.startsWith("/settings/")
  );
}

const THREAD_RETURN_ROUTE_IDS = new Set([
  "/_chat/$environmentId/$threadId",
  "/_chat/draft/$draftId",
  "/_chat/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
]);

/** The sidebar sheet can unmount while navigating away from a chat. */
export function useLastThreadsHref() {
  const router = useRouter();
  const href = useLocation({
    select: (location) => {
      const { foundRoute, routeParams } = router.getMatchedRoutes(location.pathname);
      return foundRoute && !routeParams["**"] && THREAD_RETURN_ROUTE_IDS.has(foundRoute.id)
        ? withoutAssistantCitationHash(location.href)
        : null;
    },
  });
  const [lastHref, setLastHref] = useState(href);
  if (href !== null && href !== lastHref) setLastHref(href);
  return href ?? lastHref;
}

function SidebarRailButton({
  icon,
  label,
  tooltip = label,
  isActive,
  tooltipSide,
  badge,
  onClick,
}: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly tooltip?: ReactNode;
  readonly isActive: boolean;
  readonly tooltipSide: "right" | "bottom";
  readonly badge?: ReactNode;
  readonly onClick: () => void;
}) {
  return (
    // Shrinks only when the footer row runs out of room.
    <SidebarMenuItem className="min-w-0 *:max-w-full">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton
            aria-current={isActive ? "page" : undefined}
            aria-label={label}
            isActive={isActive}
            onClick={onClick}
            size="icon"
          >
            {icon}
          </SidebarMenuButton>
        }
        label={tooltip}
        side={tooltipSide}
      />
      {badge}
    </SidebarMenuItem>
  );
}

/** Its own component, so opening and closing the sidebar does not re-render the rail. */
function SidebarInboxButton({
  isActive,
  tooltipSide,
  onClick,
}: {
  readonly isActive: boolean;
  readonly tooltipSide: "right" | "bottom";
  readonly onClick: () => void;
}) {
  const gt = useGT();
  const { needsYouCount } = useSidebarNeedsYouCount();
  const inboxLabel = gt({ context: "sidebar link to running, waiting and finished work" })`Inbox`;
  const inboxTooltip =
    needsYouCount > 0
      ? gt`${{ label: inboxLabel }} (${plural(
          { count: needsYouCount },
          {
            one: part`${{ count: needsYouCount }} needs you`,
            other: part`${{ count: needsYouCount }} need you`,
          },
        )})`
      : inboxLabel;

  return (
    <SidebarRailButton
      icon={<InboxIcon />}
      label={inboxLabel}
      tooltip={inboxTooltip}
      isActive={isActive}
      tooltipSide={tooltipSide}
      badge={
        needsYouCount > 0 ? (
          <span
            aria-hidden
            data-testid="sidebar-rail-inbox-badge"
            className="pointer-events-none absolute top-0.5 right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-warning px-0.5 text-4xs leading-none font-semibold tabular-nums text-foreground dark:text-background"
          >
            {needsYouCount > 9 ? "9+" : needsYouCount}
          </span>
        ) : null
      }
      onClick={onClick}
    />
  );
}

/**
 * Slim left icon rail on desktop (horizontal top icon strip on mobile) carrying app-level
 * destinations at the top and utilities at the bottom.
 */
export const SidebarDestinationRail = memo(function SidebarDestinationRail({
  lastThreadsHref = null,
}: {
  lastThreadsHref?: string | null;
}) {
  const navigate = useNavigate();
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const pathname = useLocation({ select: (location) => location.pathname });
  const hasMcpFailures = useAtomValue(hasMcpFailuresAtom);
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();
  const [hiddenEntries] = useHiddenNavigationEntries();
  const tooltipSide = isMobile ? "bottom" : "right";

  const closeMobileSidebar = () => {
    if (isMobile) setOpenMobile(false);
  };

  const handleThreadsClick = () => {
    closeMobileSidebar();
    void navigate({ href: lastThreadsHref ?? "/" });
  };
  const handleInboxClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/inbox" });
  };
  const handleKanbanClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/kanban" });
  };
  const handlePullRequestsClick = () => {
    closeMobileSidebar();
    void navigate({
      to: "/pull-requests",
      search: readPullRequestListPreferences(),
    });
  };
  const handleIssuesClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/issues", search: readIssueListPreferences() });
  };
  const handleScheduledTasksClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/scheduled-tasks" });
  };
  const handleUsageClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/usage" });
  };
  const handleSettingsClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/settings" });
  };

  const destinationItems = (
    <>
      <SidebarRailButton
        icon={<MessageSquareIcon />}
        label={gt`Threads`}
        isActive={isThreadsDestinationPath(pathname)}
        tooltipSide={tooltipSide}
        onClick={handleThreadsClick}
      />
      <SidebarInboxButton
        isActive={pathname === "/inbox"}
        tooltipSide={tooltipSide}
        onClick={handleInboxClick}
      />
      <SidebarRailButton
        icon={<Columns3Icon />}
        label={gt({ context: "sidebar link to the board of threads" })`Kanban`}
        isActive={pathname === "/kanban"}
        tooltipSide={tooltipSide}
        onClick={handleKanbanClick}
      />
      {pullRequestsSupported && !hiddenEntries.includes("pullRequests") ? (
        <SidebarRailButton
          icon={<PullRequestGlyph.pullRequest />}
          label={gt`Pull requests`}
          isActive={pathname === "/pull-requests"}
          tooltipSide={tooltipSide}
          onClick={handlePullRequestsClick}
        />
      ) : null}
      {issuesSupported && !hiddenEntries.includes("issues") ? (
        <SidebarRailButton
          icon={<IssueGlyph.issue />}
          label={gt({ context: "sidebar link to the list of issues" })`Issues`}
          isActive={pathname === "/issues"}
          tooltipSide={tooltipSide}
          onClick={handleIssuesClick}
        />
      ) : null}
      <SidebarRailButton
        icon={<CalendarClockIcon />}
        label={gt`Scheduled tasks`}
        isActive={pathname === "/scheduled-tasks"}
        tooltipSide={tooltipSide}
        onClick={handleScheduledTasksClick}
      />
    </>
  );

  const utilityItems = (
    <>
      <SidebarHostPressureWarning />
      <SidebarUpdatePill placement={isMobile ? "footer" : "rail"} />
      {hiddenEntries.includes("usage") ? null : (
        <SidebarRailButton
          icon={<ChartNoAxesColumnIcon />}
          label={gt`Usage`}
          isActive={pathname === "/usage"}
          tooltipSide={tooltipSide}
          onClick={handleUsageClick}
        />
      )}
      <SidebarRailButton
        icon={
          <>
            <SettingsIcon />
            {hasMcpFailures ? (
              <span
                aria-hidden
                className="absolute right-1 top-1 size-2 rounded-full bg-warning ring-2 ring-sidebar"
              />
            ) : null}
          </>
        }
        label={gt`Settings`}
        isActive={pathname === "/settings" || pathname.startsWith("/settings/")}
        tooltipSide={tooltipSide}
        onClick={handleSettingsClick}
      />
    </>
  );

  if (isMobile) {
    return (
      <nav
        aria-label={gt`Navigation`}
        data-sidebar-rail="mobile"
        className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-sidebar-border/60 px-2 py-1.5"
      >
        <SidebarMenu className="w-auto flex-row items-center">{destinationItems}</SidebarMenu>
        <SidebarMenu className="ml-auto w-auto flex-row items-center">{utilityItems}</SidebarMenu>
      </nav>
    );
  }

  return (
    <nav
      aria-label={gt`Navigation`}
      data-sidebar-rail="desktop"
      className="flex w-11 shrink-0 flex-col items-center border-r border-sidebar-border/60 py-2"
    >
      <SidebarMenu className="w-auto items-center">{destinationItems}</SidebarMenu>
      <SidebarMenu className="mt-auto w-auto items-center">{utilityItems}</SidebarMenu>
    </nav>
  );
});

export const SidebarChromeFooter = memo(function SidebarChromeFooter() {
  return (
    <div className="hidden border-t border-sidebar-border/60 has-[>[data-sidebar=footer]>:not([data-sidebar=menu]),>[data-sidebar=footer]>[data-sidebar=menu]:not(:empty)]:block">
      <SidebarFooter>
        <SidebarProviderUpdatePill />
        <SidebarUpdateArchitectureWarning />
        <SidebarMenu className="flex-row items-center empty:hidden">
          <SidebarThreadUndoNotice />
        </SidebarMenu>
      </SidebarFooter>
    </div>
  );
});
