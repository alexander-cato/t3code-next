import { useAuth, useClerk } from "@clerk/react";
import { LogOutIcon, MessageSquareIcon, ServerIcon, SmartphoneIcon } from "lucide-react";
import { msg, T, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";
import { createPortal } from "react-dom";

import { signOutOidc, useOidcSnapshot } from "../../cloud/oidcAuth";
import { cloudAuthProvider } from "../../cloud/publicConfig";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { MobileClientsUserProfilePage } from "./MobileClientsUserProfilePage";
import { T3ChatUserProfilePage } from "./T3ChatUserProfilePage";
import { T3ConnectUserProfilePage } from "./T3ConnectUserProfilePage";

export const T3_CONNECT_ACCOUNT_PAGES = [
  {
    label: msg("Mobile clients"),
    url: "mobile-clients",
    icon: <SmartphoneIcon className="size-4" />,
    content: <MobileClientsUserProfilePage />,
  },
  {
    label: "T3 Connect",
    url: "t3-connect",
    icon: <ServerIcon className="size-4" />,
    content: <T3ConnectUserProfilePage />,
  },
  {
    label: "T3 Chat",
    url: "t3-chat",
    icon: <MessageSquareIcon className="size-4" />,
    content: <T3ChatUserProfilePage />,
  },
] as const;

export type T3ConnectAccountPageUrl = (typeof T3_CONNECT_ACCOUNT_PAGES)[number]["url"];

type PortalTargets = Readonly<Record<string, HTMLDivElement | undefined>>;
type OidcAccountTab = "t3-connect" | "mobile-clients";

/** Keep portals rendered while the modal can open; Clerk owns the custom-page DOM nodes. */
function useClerkConnectAccountPage(): {
  readonly open: ((page?: T3ConnectAccountPageUrl) => void) | null;
  readonly portals: ReactNode;
} {
  const clerk = useClerk();
  const { isSignedIn } = useAuth();
  const m = useMessages();
  const [targets, setTargets] = useState<PortalTargets>({});

  const open = (page: T3ConnectAccountPageUrl = "t3-connect") => {
    const setTarget = (key: string, element: HTMLDivElement | undefined) =>
      setTargets((current) => ({ ...current, [key]: element }));
    clerk.openUserProfile({
      __experimental_startPath: `/${page}`,
      customPages: T3_CONNECT_ACCOUNT_PAGES.map((page) => ({
        label: m(page.label),
        url: page.url,
        mount: (element: HTMLDivElement) => setTarget(`content:${page.url}`, element),
        unmount: () => setTarget(`content:${page.url}`, undefined),
        mountIcon: (element: HTMLDivElement) => setTarget(`icon:${page.url}`, element),
        unmountIcon: () => setTarget(`icon:${page.url}`, undefined),
      })),
    });
  };

  const portals = T3_CONNECT_ACCOUNT_PAGES.flatMap((page) => {
    const content = targets[`content:${page.url}`];
    const icon = targets[`icon:${page.url}`];
    return [
      content ? createPortal(page.content, content, `content:${page.url}`) : null,
      icon ? createPortal(page.icon, icon, `icon:${page.url}`) : null,
    ];
  });

  return { open: isSignedIn ? open : null, portals };
}

function useOidcConnectAccountPage(): {
  readonly open: ((page?: T3ConnectAccountPageUrl) => void) | null;
  readonly portals: ReactNode;
} {
  const snapshot = useOidcSnapshot();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<OidcAccountTab>("t3-connect");

  const open = (page: T3ConnectAccountPageUrl = "t3-connect") => {
    setActiveTab(page === "mobile-clients" ? "mobile-clients" : "t3-connect");
    setDialogOpen(true);
  };

  const signedInSnapshot = snapshot._tag === "SignedIn" ? snapshot : null;
  const accountSummary = signedInSnapshot
    ? signedInSnapshot.name &&
      signedInSnapshot.email &&
      signedInSnapshot.name !== signedInSnapshot.email
      ? `${signedInSnapshot.name} (${signedInSnapshot.email})`
      : (signedInSnapshot.email ?? signedInSnapshot.name ?? signedInSnapshot.accountId)
    : null;

  const portals = signedInSnapshot ? (
    <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>T3 Connect Account</T>
          </DialogTitle>
          {accountSummary ? (
            <p className="truncate text-xs text-muted-foreground">{accountSummary}</p>
          ) : null}
          <div className="flex flex-wrap gap-1.5 pt-1">
            <Button
              size="sm"
              variant={activeTab === "t3-connect" ? "secondary" : "ghost"}
              onClick={() => setActiveTab("t3-connect")}
            >
              <ServerIcon className="size-3.5" />
              <span>T3 Connect</span>
            </Button>
            <Button
              size="sm"
              variant={activeTab === "mobile-clients" ? "secondary" : "ghost"}
              onClick={() => setActiveTab("mobile-clients")}
            >
              <SmartphoneIcon className="size-3.5" />
              <span>
                <T>Mobile clients</T>
              </span>
            </Button>
          </div>
        </DialogHeader>
        <DialogPanel>
          {activeTab === "mobile-clients" ? (
            <MobileClientsUserProfilePage />
          ) : (
            <T3ConnectUserProfilePage />
          )}
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button
            variant="outline"
            onClick={() => {
              setDialogOpen(false);
              void signOutOidc();
            }}
          >
            <LogOutIcon className="size-3.5" />
            <span>
              <T>Sign out</T>
            </span>
          </Button>
          <Button variant="ghost" onClick={() => setDialogOpen(false)}>
            <T>Close</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  ) : null;

  return { open: signedInSnapshot ? open : null, portals };
}

// The provider is fixed per build, so every render calls the same hook.
export const useT3ConnectAccountPage: () => {
  readonly open: ((page?: T3ConnectAccountPageUrl) => void) | null;
  readonly portals: ReactNode;
} = cloudAuthProvider() === "oidc" ? useOidcConnectAccountPage : useClerkConnectAccountPage;
