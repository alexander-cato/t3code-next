import { useAtomValue } from "@effect/atom-react";
import {
  ACCESS_REQUEST_DETAILS,
  ACCESS_REQUEST_LABEL,
  ACCESS_REVIEW_GUARD_MS,
  accessRequestLayout,
  accessRequestView,
  copyAccessValueLabel,
  type AccessRequestRow,
  type AccessRequestView,
  type ThreadPendingApproval,
} from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { withTextDirectionMark } from "@t3tools/shared/textDirection";
import { msg } from "gt-i18n";
import { useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import monoFont from "../../assets/fonts/MesloLGS-NF-Regular.ttf";
import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { questionInbox } from "../../state/questionInbox.ts";
import { useEnvironmentScope, useEnvironmentScopes } from "../../state/server.ts";
import { useDeadlinePassed } from "../../state/threadList.ts";
import { respondingRequestsAtom, respondToApproval } from "../../state/threadRequests.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useTheme } from "../../ui/theme.ts";
import { copyText } from "../../ui/uikit.ts";

interface AccessProps {
  readonly threadRef: ScopedThreadRef;
  readonly approval: ThreadPendingApproval;
  readonly disabled: boolean;
}

function useAccessView(
  threadRef: ScopedThreadRef,
  approval: ThreadPendingApproval | undefined,
  canOperate: boolean,
) {
  const m = useMessages();
  const live = useAtomValue(environmentThreadDetails.statusAtom(threadRef)) === "live";
  const canAllow = useEnvironmentScopes(threadRef.environmentId, approval?.accessRequest?.scopes);
  return approval && accessRequestView(approval, { canOperate, canAllow, live }, m);
}

export function AccessRequestCard(props: AccessProps & { readonly canOperate: boolean }) {
  const theme = useTheme();
  const { approval, threadRef } = props;
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const view = useAccessView(threadRef, approval, props.canOperate);
  if (!view) return null;
  const layout = accessRequestLayout(view, "compact");
  const open = (details: boolean) =>
    // `navigate` keeps a double tap from stacking a second reader.
    navigation.navigate("AccessRequest", {
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
      requestId: approval.requestId,
      details,
    });
  return (
    <View layout={{ gap: 8 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon name="exclamationmark.shield" size={17} color={theme.warningForeground} />
        <Text fontSize={16} fontWeight="bold" color={theme.foreground} layout={{ flex: 1 }}>
          {view.question}
        </Text>
      </View>
      <Rows rows={layout.rows} preview={layout.reviewLabel !== null} />
      {!layout.reviewLabel && <ContextLines view={view} />}
      {view.details.length > 0 && !layout.reviewLabel ? (
        <Disclosure expanded={false} onPress={() => open(true)} />
      ) : null}
      <Actions {...props} view={view} onReview={() => open(false)} />
    </View>
  );
}

const readerKey = (params: DetailRoutes["AccessRequest"]) =>
  JSON.stringify([params.environmentId, params.threadId, params.requestId]);

/** The whole request. It stays open when sending the answer fails, so it can be tried again. */
export function AccessRequestScreen() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["AccessRequest"];
  const { environmentId, threadId, requestId } = params;
  const threadRef = useMemo(() => ({ environmentId, threadId }), [environmentId, threadId]);
  // `navigate` can swap the request in an open reader, so state and the tap guard follow this key.
  const key = readerKey(params);
  // Kept here because the lazy page reuses its cells, which would forget it.
  const [toggled, setToggled] = useState({ key, open: params.details });
  const details = toggled.key === key ? toggled.open : params.details;
  const m = useMessages();
  const bottom = useBottomInset();
  const theme = useTheme();
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const approval = pending?.approvals.find((item) => item.requestId === requestId);
  const responding = useAtomValue(respondingRequestsAtom)[requestId] === true;
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const view = useAccessView(threadRef, approval, canOperate);
  const open = view && approval;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      <NavigationBar title={{ text: m(ACCESS_REQUEST_LABEL) }} />
      {/* One page for both states: a page mounted later starts underneath the navigation bar. */}
      <ScrollPage lazy paddingHorizontal={20} paddingTop={16} paddingBottom={12} gap={12}>
        {open ? (
          <>
            <Text fontSize={18} fontWeight="bold" color={theme.foreground}>
              {view.question}
            </Text>
            <Rows rows={view.rows} preview={false} />
            <ContextLines view={view} />
            {view.details.length > 0 && (
              <Disclosure expanded={details} onPress={() => setToggled({ key, open: !details })} />
            )}
            {details && <Rows rows={view.details} preview={false} />}
          </>
        ) : (
          <Text fontSize={15} color={theme.muted}>
            {m(msg("This request is no longer pending."))}
          </Text>
        )}
      </ScrollPage>
      {open && (
        <View layout={{ paddingLeft: 20, paddingRight: 20, paddingBottom: Math.max(12, bottom) }}>
          <Actions
            key={key}
            view={view}
            threadRef={threadRef}
            approval={approval}
            disabled={responding}
            onAnswered={() => {
              // Closed or showing another request by now, `goBack` would close the wrong screen.
              const { routes, index } = navigation.getState();
              const shown = routes[index]?.params as DetailRoutes["AccessRequest"] | undefined;
              if (navigation.isFocused() && shown && readerKey(shown) === key) navigation.goBack();
            }}
          />
        </View>
      )}
    </View>
  );
}

function Actions(
  props: AccessProps & {
    readonly view: AccessRequestView;
    readonly onReview?: () => void;
    readonly onAnswered?: () => void;
  },
) {
  const theme = useTheme();
  const [readyAt] = useState(() => Date.now() + ACCESS_REVIEW_GUARD_MS);
  const ready = useDeadlinePassed(readyAt);
  const disabled = props.disabled || props.view.disabled || !ready;
  const { options, reviewLabel } = accessRequestLayout(
    props.view,
    props.onReview ? "compact" : "reader",
  );
  return (
    <View layout={{ gap: 10 }}>
      <View layout={{ height: 1 }} style={{ background: theme.border }} />
      <Text fontSize={13} lineHeight={18} color={theme.muted}>
        {props.view.note}
      </Text>
      <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {options.map((option) => (
          <View key={option.decision} layout={{ flex: 1, minWidth: 112 }}>
            <Button
              label={option.label}
              tone={option.decision === "accept" ? "primary" : "secondary"}
              disabled={disabled}
              fullWidth
              compact
              onPress={() => {
                if (
                  disabled ||
                  !questionInbox.beginAccessDecision(
                    props.threadRef,
                    props.approval,
                    option.decision,
                  )
                )
                  return;
                void respondToApproval(
                  props.threadRef,
                  props.approval.requestId,
                  option.decision,
                ).then((result) => {
                  if (result?._tag === "Success") props.onAnswered?.();
                });
              }}
            />
          </View>
        ))}
        {reviewLabel && props.onReview && (
          <View layout={{ flex: 1, minWidth: 196 }}>
            <Button label={reviewLabel} tone="primary" fullWidth compact onPress={props.onReview} />
          </View>
        )}
      </View>
    </View>
  );
}

function Disclosure({ expanded, onPress }: { expanded: boolean; onPress: () => void }) {
  const m = useMessages();
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      layout={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: 6 }}
    >
      <Icon name={expanded ? "chevron.down" : "chevron.right"} size={11} color={theme.muted} />
      <Text fontSize={14} color={theme.muted}>
        {m(ACCESS_REQUEST_DETAILS)}
      </Text>
    </Pressable>
  );
}

function ContextLines({ view }: { view: AccessRequestView }) {
  const theme = useTheme();
  return view.context.map((line, index) => (
    // oxlint-disable-next-line react/no-array-index-key -- immutable context lines can be identical
    <Text key={index} fontSize={14} lineHeight={20} color={theme.muted}>
      {line}
    </Text>
  ));
}

function Rows({ rows, preview }: { rows: ReadonlyArray<AccessRequestRow>; preview: boolean }) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <View layout={{ gap: 8 }}>
      {rows.map((row, index) => {
        if (row.kind === "access") {
          return (
            // oxlint-disable-next-line react/no-array-index-key -- rows keep server order
            <Text key={index} fontSize={14} lineHeight={20} color={theme.warningForeground}>
              {row.text}
            </Text>
          );
        }
        if (row.kind === "target") {
          return (
            // oxlint-disable-next-line react/no-array-index-key -- multiple targets can have the same title
            <View key={index} layout={{ flexDirection: "row", gap: 8 }}>
              <Text fontSize={14} color={theme.muted}>
                {row.label}
              </Text>
              <Text layout={{ flex: 1 }} fontWeight="medium" fontSize={14} color={theme.foreground}>
                {withTextDirectionMark(row.text)}
              </Text>
            </View>
          );
        }
        const code = row.kind === "code";
        return (
          // oxlint-disable-next-line react/no-array-index-key -- same-named scripts and attachments keep server order
          <View key={index} layout={{ flexDirection: "row", gap: 12 }}>
            {row.kind === "message" && (
              <View layout={{ width: 2 }} style={{ background: theme.border }} />
            )}
            <View layout={{ flex: 1, gap: 2 }}>
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Text layout={{ flex: 1 }} fontSize={13} fontWeight="medium" color={theme.muted}>
                  {row.label}
                </Text>
                {!preview && row.raw !== "" && (
                  <Pressable
                    accessibilityTitle={m(copyAccessValueLabel(row.label))}
                    layout={{
                      width: 44,
                      height: 44,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                    onPress={() => copyText(row.raw)}
                  >
                    <Icon name="doc.on.doc" color={theme.muted} size={15} />
                  </Pressable>
                )}
              </View>
              {!preview && row.copyHint && (
                <Text fontSize={13} lineHeight={18} color={theme.warningForeground}>
                  {row.copyHint}
                </Text>
              )}
              {row.name !== undefined && (
                <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
                  {row.name}
                </Text>
              )}
              <Text
                {...(code ? { font: monoFont } : {})}
                fontSize={code ? 13 : 15}
                numberOfLines={0}
                lineHeight={code ? 19 : 22}
                color={theme.foreground}
              >
                {code ? row.text : withTextDirectionMark(row.text)}
              </Text>
            </View>
          </View>
        );
      })}
    </View>
  );
}
