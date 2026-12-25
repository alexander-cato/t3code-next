import { Button } from "../../components/ui/Button";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderApprovalDecision,
  ProviderApprovalOption,
} from "@t3tools/contracts/providerPolicy";
import {
  accessRequestView,
  approvalDetailNeedsExpansion,
  approvalDetailPreview,
  type ApprovalDetailRow,
  type ApprovalTextPart,
  approvalTextParts,
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PROJECT_APPROVAL_LABEL,
  providerApprovalRows,
  PUSH_HOOKS_APPROVAL_QUESTION,
  pushHooksApprovalRows,
} from "@t3tools/client-runtime/state/thread-requests";
import { T, useGT, useMessages, plural, part as gtPart } from "gt-react-native";
import { type ComponentRef, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import type { PendingApproval } from "@t3tools/client-runtime/work-log/thread-feed";
import { useEnvironmentScope, useEnvironmentScopes } from "../../state/session";

export interface PendingApprovalCardProps {
  readonly environmentId: EnvironmentId;
  readonly canOperateThread: boolean;
  /** False while the thread's environment is disconnected. */
  readonly live?: boolean;
  readonly approval: PendingApproval;
  readonly respondingApprovalId: RuntimeRequestId | null;
  readonly onRespond: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
}

export function PendingApprovalCard(props: PendingApprovalCardProps) {
  const gt = useGT();
  const m = useMessages();
  const canRememberApproval = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const canAllow = useEnvironmentScopes(props.environmentId, props.approval.accessRequest?.scopes);
  const access = accessRequestView(props.approval, canAllow, m);
  const options: ReadonlyArray<ProviderApprovalOption> = access?.options ??
    props.approval.options ?? [
      { decision: "accept", label: gt`Allow once` },
      { decision: "acceptForSession", label: gt`Allow session` },
      {
        decision: "decline",
        label: gt({ context: "verb, rejects the approval request" })`Decline`,
      },
    ];
  const warning = options.find((option) => option.warning)?.warning;
  const canRespond = props.approval.responseCapability === "live";
  const disabled =
    !canRespond || props.live === false || props.respondingApprovalId === props.approval.requestId;
  const [explanationOpen, setExplanationOpen] = useState(false);
  // T3 Code's own question reads as the app asking: a plain sentence, then what it names.
  const { pushHooks } = props.approval;
  const providerDetails = pushHooks || access ? undefined : providerApprovalRows(props.approval, m);
  return (
    <View className="gap-2.5 rounded-[20px] border border-border bg-card-alt p-4">
      <Text className="font-t3-bold text-2xs tracking-[1.1px] text-foreground-secondary">
        {gt`Approval needed`.toUpperCase()}
      </Text>
      <Text className="font-t3-bold text-lg text-foreground">
        {access
          ? access.question
          : pushHooks
            ? m(PUSH_HOOKS_APPROVAL_QUESTION)
            : (props.approval.appName ?? props.approval.requestKind)}
      </Text>
      {access ? (
        <View className="gap-2">
          {access.rows.map((row, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- rows never reorder and two may read alike
            <View key={index} className="gap-0.5">
              <Text className="font-sans text-xs text-foreground-muted">
                {row.name ? `${row.label}  ${row.name}` : row.label}
              </Text>
              <ApprovalValue value={row.code} scroll={approvalDetailNeedsExpansion(row.code)} />
            </View>
          ))}
          <Text className="font-sans text-xs leading-normal text-foreground-muted">
            {access.note}
          </Text>
        </View>
      ) : pushHooks ? (
        <View className="gap-1.5">
          {pushHooksApprovalRows(pushHooks, m).map((row, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- rows never reorder and two hooks may read alike
            <View key={index} className="gap-0.5">
              <Text className="font-sans text-xs text-foreground-muted">{row.label}</Text>
              <Text selectable className="font-sans text-sm leading-normal text-foreground">
                {row.name ? `${row.name}  ` : null}
                <Text className="font-mono text-sm text-foreground">{row.code}</Text>
              </Text>
            </View>
          ))}
        </View>
      ) : providerDetails ? (
        <View className="gap-2">
          {providerDetails.rows.map((row) => (
            <ProviderApprovalDetail key={row.label} row={row} />
          ))}
          {providerDetails.missing ? (
            <Text className="text-sm text-foreground-muted">{providerDetails.missing}</Text>
          ) : null}
        </View>
      ) : props.approval.detail ? (
        <ApprovalValue value={props.approval.detail} />
      ) : null}
      {props.approval.reason ? (
        <Text className="font-sans text-xs leading-normal text-warning-foreground">
          {props.approval.reason}
        </Text>
      ) : null}
      {props.approval.fullAccessOverride ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: explanationOpen }}
          onPress={() => setExplanationOpen((open) => !open)}
        >
          <Text className="font-t3-bold text-xs text-foreground-secondary underline">
            {m(FULL_ACCESS_OVERRIDE_QUESTION)}
          </Text>
          {explanationOpen ? (
            <Text className="mt-1 font-sans text-xs leading-normal text-foreground-muted">
              {fullAccessOverrideExplanation(props.approval.fullAccessOverride, m)}
            </Text>
          ) : null}
        </Pressable>
      ) : null}
      {!canRespond ? (
        <Text className="font-sans text-sm leading-5 text-foreground-muted">
          <T>
            The provider process for this request is no longer available. Interrupt or restart the
            run to continue.
          </T>
        </Text>
      ) : null}
      {warning ? (
        <Text className="font-sans text-xs leading-normal text-warning-foreground">{warning}</Text>
      ) : null}
      <View className="gap-2">
        {options
          .filter((option) => option.scope !== "project" || canRememberApproval)
          .map((option) => (
            <Button
              key={option.decision}
              label={option.scope === "project" ? m(PROJECT_APPROVAL_LABEL) : option.label}
              tone={
                option.decision === "accept"
                  ? "primary"
                  : option.decision === "decline"
                    ? "danger"
                    : "secondary"
              }
              disabled={disabled || !props.canOperateThread}
              onPress={() => void props.onRespond(props.approval.requestId, option.decision)}
              fullWidth
            />
          ))}
      </View>
      {!props.canOperateThread ? (
        <Text className="font-sans text-xs text-foreground-muted">
          <T>This connection cannot respond to approvals.</T>
        </Text>
      ) : null}
    </View>
  );
}

function ProviderApprovalDetail({ row }: { readonly row: ApprovalDetailRow }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const expandable = approvalDetailNeedsExpansion(row.code);
  const toggle = gt`Full text`;
  return (
    <View className="gap-0.5">
      {expandable ? (
        <Pressable
          accessibilityLabel={`${row.label}, ${toggle}`}
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          className="min-h-11 justify-center"
          onPress={() => setExpanded((open) => !open)}
        >
          <Text className="text-xs text-foreground-muted">
            {row.label} <Text className="underline">{toggle}</Text>
          </Text>
          {expanded ? null : (
            <Text className="font-mono text-sm text-foreground-secondary">
              {approvalDetailPreview(row.code)}
            </Text>
          )}
        </Pressable>
      ) : (
        <Text className="text-xs text-foreground-muted">{row.label}</Text>
      )}
      {!expandable || expanded ? <ApprovalValue value={row.code} scroll={expandable} /> : null}
    </View>
  );
}

function ApprovalValue({ value, scroll }: { readonly value: string; readonly scroll?: boolean }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const detail = approvalTextParts(value);
  if (detail.hiddenLength === 0) {
    return scroll ? (
      <ApprovalTextScroll parts={detail.parts} />
    ) : (
      <ApprovalTextParts parts={detail.parts} />
    );
  }
  return (
    <>
      <ApprovalTextScroll parts={detail.parts} />
      <Text className="font-sans text-xs leading-normal text-warning-foreground">
        {gt`${plural(
          { count: detail.hiddenLength },
          {
            one: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString(locale) }} character in the middle is not shown.`,
            other: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString(locale) }} characters in the middle are not shown.`,
          },
        )} The text ends with:`}
      </Text>
      <ApprovalTextScroll parts={detail.tail} fromEnd />
    </>
  );
}

/**
 * Approval text in a height-capped box that scrolls on its own, so long prompts never push
 * the approval buttons off-screen. When `fromEnd` is set, the box opens on its last line.
 */
function ApprovalTextScroll(props: {
  readonly parts: ReadonlyArray<ApprovalTextPart>;
  readonly fromEnd?: boolean;
}) {
  const box = useRef<ComponentRef<typeof ScrollView>>(null);
  return (
    <ScrollView
      ref={box}
      className="max-h-40 grow-0"
      nestedScrollEnabled
      alwaysBounceVertical={false}
      onContentSizeChange={
        props.fromEnd ? () => box.current?.scrollToEnd({ animated: false }) : undefined
      }
    >
      <ApprovalTextParts parts={props.parts} />
    </ScrollView>
  );
}

function ApprovalTextParts(props: { readonly parts: ReadonlyArray<ApprovalTextPart> }) {
  return (
    <Text selectable className="font-sans text-sm leading-normal text-foreground-secondary">
      {props.parts.map((part, index) =>
        part.named ? (
          // Tinted only: a second font inside wrapped lines makes Android lay the text out shorter
          // than it draws, which cuts off its last lines.
          // oxlint-disable-next-line react/no-array-index-key -- parts never reorder and two may read alike
          <Text key={index} className="text-warning-foreground">
            {part.text}
          </Text>
        ) : (
          part.text
        ),
      )}
    </Text>
  );
}
