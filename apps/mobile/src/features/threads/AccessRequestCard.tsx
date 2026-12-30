import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  ACCESS_REQUEST_DETAILS,
  ACCESS_REQUEST_LABEL,
  ACCESS_REVIEW_GUARD_MS,
  accessRequestLayout,
  accessRequestView,
  copyAccessValueLabel,
  type AccessRequestRow,
  type ThreadPendingApproval,
} from "@t3tools/client-runtime/state/thread-requests";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import { useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { useDeadlinePassed } from "../../lib/clock";
import { questionInbox } from "../../state/questionInbox";
import { useEnvironmentScopes } from "../../state/session";
import { environmentThreadDetails } from "../../state/threads";
import { CopyTextButton } from "./CopyTextButton";

export function AccessRequestCard({
  approval,
  threadRef,
  disabled: busy,
  canOperate,
  onRespond,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly approval: ThreadPendingApproval;
  readonly disabled: boolean;
  readonly canOperate: boolean;
  readonly onRespond: (decision: ProviderApprovalDecision) => Promise<unknown>;
}) {
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const fontScale = Math.max(1, useWindowDimensions().fontScale);
  const [reader, setReader] = useState(false);
  const [details, setDetails] = useState(false);
  const [readyAt, setReadyAt] = useState(() => Date.now() + ACCESS_REVIEW_GUARD_MS);
  const ready = useDeadlinePassed(readyAt);
  const pending = useRef(false);
  const open = (showDetails: boolean) => {
    setReadyAt(Date.now() + ACCESS_REVIEW_GUARD_MS);
    setDetails(showDetails);
    setReader(true);
  };
  const live = useAtomValue(environmentThreadDetails.statusAtom(threadRef)) === "live";
  const canAllow = useEnvironmentScopes(threadRef.environmentId, approval.accessRequest?.scopes);
  const view = accessRequestView(approval, { canOperate, canAllow, live }, m);
  if (!view) return null;
  const disabled = busy || view.disabled;
  const layout = accessRequestLayout(view, "compact");
  const footer = (full: boolean) => {
    const { options, reviewLabel } = full ? accessRequestLayout(view, "reader") : layout;
    return (
      <View className="gap-3 border-t border-border pt-3">
        <Text className="text-xs leading-normal text-foreground-muted">{view.note}</Text>
        <View className="flex-row flex-wrap gap-2">
          {options.map((option) => (
            <View
              key={option.decision}
              className="min-w-0 max-w-full grow"
              style={{ flexBasis: 112 * fontScale }}
            >
              <Button
                label={option.label}
                fullWidth
                tone={option.decision === "accept" ? "primary" : "secondary"}
                disabled={disabled || !ready}
                onPress={() => {
                  if (disabled || !ready || pending.current) return;
                  if (!questionInbox.beginAccessDecision(threadRef, approval, option.decision))
                    return;
                  pending.current = true;
                  void onRespond(option.decision).finally(() => {
                    pending.current = false;
                    setReader(false);
                  });
                }}
              />
            </View>
          ))}
          {reviewLabel && (
            <View className="min-w-0 max-w-full grow" style={{ flexBasis: 176 * fontScale }}>
              <Button label={reviewLabel} tone="primary" fullWidth onPress={() => open(false)} />
            </View>
          )}
        </View>
      </View>
    );
  };
  const context = view.context.map((line, index) => (
    // oxlint-disable-next-line react/no-array-index-key -- immutable context lines can be identical
    <Text key={index} className="text-sm leading-normal text-foreground-muted">
      {line}
    </Text>
  ));
  return (
    <View className="gap-2 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="flex-row items-center gap-2">
        <SymbolView
          name="exclamationmark.shield"
          size={17}
          tintColorClassName="accent-warning-foreground"
        />
        <Text accessibilityRole="header" className="shrink font-t3-bold text-base">
          {view.question}
        </Text>
      </View>
      <AccessRows rows={layout.rows} preview={layout.reviewLabel !== null} />
      {!layout.reviewLabel && context}
      {view.details.length > 0 && !layout.reviewLabel ? (
        <Disclosure onPress={() => open(true)} expanded={false} />
      ) : null}
      {footer(false)}
      {reader && (
        <Sheet title={m(ACCESS_REQUEST_LABEL)} fullHeight onClose={() => setReader(false)}>
          <SheetScrollView className="flex-1" contentContainerClassName="gap-3 px-5 pt-4">
            <Text accessibilityRole="header" className="font-t3-bold text-lg">
              {view.question}
            </Text>
            <AccessRows rows={view.rows} preview={false} />
            {context}
            {view.details.length > 0 && (
              <Disclosure onPress={() => setDetails(!details)} expanded={details} />
            )}
            {details && <AccessRows rows={view.details} preview={false} />}
          </SheetScrollView>
          <View className="px-5" style={{ paddingBottom: Math.max(12, insets.bottom) }}>
            {footer(true)}
          </View>
        </Sheet>
      )}
    </View>
  );
}

function Disclosure({ expanded, onPress }: { expanded: boolean; onPress: () => void }) {
  const m = useMessages();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      className="min-h-11 flex-row items-center gap-1.5 active:opacity-70"
      onPress={onPress}
    >
      <SymbolView
        name={expanded ? "chevron.down" : "chevron.right"}
        size={11}
        tintColorClassName="accent-foreground-muted"
      />
      <Text className="text-sm text-foreground-muted">{m(ACCESS_REQUEST_DETAILS)}</Text>
    </Pressable>
  );
}

function AccessRows({
  rows,
  preview,
}: {
  rows: ReadonlyArray<AccessRequestRow>;
  preview: boolean;
}) {
  const m = useMessages();
  return rows.map((row, index) => {
    if (row.kind === "access") {
      return (
        // oxlint-disable-next-line react/no-array-index-key -- rows keep server order
        <Text key={index} className="text-sm leading-normal text-warning-foreground">
          {row.text}
        </Text>
      );
    }
    if (row.kind === "target") {
      return (
        // oxlint-disable-next-line react/no-array-index-key -- multiple targets can have the same title
        <View key={index} className="flex-row items-baseline gap-2">
          <Text className="text-sm text-foreground-muted">{row.label}</Text>
          <Text selectable className="shrink font-t3-medium text-sm">
            {row.text}
          </Text>
        </View>
      );
    }
    const className = row.kind === "message" ? "my-1 border-l-2 border-border pl-3" : undefined;
    return (
      // oxlint-disable-next-line react/no-array-index-key -- same-named scripts and attachments keep server order
      <View key={index} className={className}>
        <View className="flex-row items-center justify-between gap-2">
          <Text className="min-w-0 flex-1 font-t3-medium text-xs text-foreground-muted">
            {row.label}
          </Text>
          {!preview && row.raw !== "" && (
            <CopyTextButton
              text={row.raw}
              accessibilityLabel={m(copyAccessValueLabel(row.label))}
            />
          )}
        </View>
        {!preview && row.copyHint && (
          <Text className="text-xs leading-normal text-warning-foreground">{row.copyHint}</Text>
        )}
        {row.name !== undefined && (
          <Text selectable className="font-t3-medium text-sm">
            {row.name}
          </Text>
        )}
        <Text
          selectable
          className={
            row.kind === "code" ? "font-mono text-xs leading-5" : "text-sm leading-relaxed"
          }
        >
          {row.text}
        </Text>
      </View>
    );
  });
}
