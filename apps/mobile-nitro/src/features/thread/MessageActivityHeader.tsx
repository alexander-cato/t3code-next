import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type EnvironmentId, type ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { openTabDetail } from "../../navigation/rootNavigation.ts";
import {
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import { useMessages } from "../../i18n/messages.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";

interface HeaderProps {
  readonly label: string;
  readonly summary: string;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}

export function TaskActivityHeader(
  props: HeaderProps & {
    readonly environmentId: EnvironmentId;
    readonly taskId: ScheduledTaskId;
  },
) {
  const { environmentId, taskId } = props;
  const theme = useTheme();
  const m = useMessages();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const tasks = useAtomValue(serverEnvironment.scheduledTasksLive({ environmentId, input: {} }));
  const task = AsyncResult.getOrElse(tasks, () => null)?.tasks.find((entry) => entry.id === taskId);
  const open = () => {
    if (task && readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
      openTabDetail("SettingsTab", "ScheduledTask", { environmentId, taskId });
  };
  const title = m(msg("Open automation"));
  return (
    <View layout={{ flex: 1, flexDirection: "row", alignItems: "center" }}>
      <MessageActivityHeader {...props} label={task?.title.trim() || props.label} />
      {task && canOperate ? (
        <View layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
          <Icon name="arrow.up.right" size={12} color={theme.iconSubtle} />
          <MenuOverlay
            accessibilityTitle={title + ", " + task.title}
            items={[{ id: "open", title, group: "", on: false }]}
            onPress={open}
            onSelect={open}
          />
        </View>
      ) : null}
    </View>
  );
}

export function SenderActivityHeader(props: HeaderProps & { readonly target: ScopedThreadRef }) {
  const title = useAtomValue(environmentThreadShells.quietThreadShellAtom(props.target), (shell) =>
    shell?.title.trim(),
  );
  return <MessageActivityHeader {...props} label={title || props.label} />;
}

export function MessageActivityHeader(props: HeaderProps) {
  const theme = useTheme();
  const m = useMessages();
  const action = props.expanded ? m(msg("Show less")) : m(msg("Show more"));
  return (
    <View layout={{ flex: 1, minHeight: 44, flexDirection: "row", alignItems: "center", gap: 6 }}>
      <Icon
        name={props.expanded ? "chevron.down" : "chevron.right"}
        size={11}
        color={theme.iconSubtle}
      />
      <Text
        fontSize={13}
        fontWeight="medium"
        color={theme.foreground}
        numberOfLines={1}
        layout={{ maxWidth: "50%" }}
      >
        {props.label}
      </Text>
      <Text fontSize={13} color={theme.secondary} layout={{ flex: 1 }} numberOfLines={1}>
        {props.summary}
      </Text>
      <MenuOverlay
        accessibilityTitle={`${props.label}, ${props.summary}, ${action}`}
        items={[{ id: "toggle", title: action, group: "", on: false }]}
        onPress={props.onToggle}
        onSelect={props.onToggle}
      />
    </View>
  );
}
