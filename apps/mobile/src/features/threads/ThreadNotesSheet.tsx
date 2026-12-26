import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { parseWikiLinks, resolveWikiLink } from "@t3tools/client-runtime/wiki-links";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { THREAD_NOTE_MAX_LENGTH } from "@t3tools/contracts/threadNotes";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { FitSheet } from "../../components/ui/FitSheet";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useThreadShells } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { threadNotesEnvironment } from "../../state/threadNotes";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

const SAVE_DELAY_MS = 800;

type NotesTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

/** The thread's note, the threads it links with `[[title]]`, its pins and its backlinks. */
export function ThreadNotesSheet({ route }: StaticScreenProps<NotesTarget>) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId, threadId } = route.params;
  const query = useEnvironmentQuery(
    threadNotesEnvironment.notes({ environmentId, input: { threadId } }),
  );
  const snapshot = query.data;
  const threads = useThreadShells().filter(
    (thread) =>
      thread.environmentId === environmentId &&
      thread.deletedAt === null &&
      isListedThreadLineage(thread.lineage),
  );
  const setBody = useAtomCommand(threadNotesEnvironment.setBody, "thread note save");
  const unpin = useAtomCommand(threadNotesEnvironment.unpin, "thread message unpin");
  const openThread = useOpenLinkedThread();
  const [draft, setDraft] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const body = draft ?? snapshot?.body ?? "";

  const save = async () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
    const text = draftRef.current;
    if (text === null) return;
    const result = await setBody({ environmentId, input: { threadId, body: text } });
    if (result._tag === "Success" && draftRef.current === text) {
      draftRef.current = null;
      setDraft(null);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends an edit still waiting on its debounce when the sheet closes, so closing never loses typing
  useEffect(
    () => () => {
      if (timerRef.current !== null) void save();
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- runs once per sheet; save reads refs
    [],
  );

  const links = [...new Set(parseWikiLinks(body))].map((title) => ({
    title,
    target: resolveWikiLink(title, threads),
  }));

  return (
    <FitSheet
      header={
        <SheetHeader
          title={gt({ context: "a thread's notes and pinned messages" })`Notes`}
          onCancel={() => navigation.goBack()}
          accessibilityLabel={gt`Close notes`}
        />
      }
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      automaticallyAdjustKeyboardInsets
      contentContainerClassName="px-5 pt-4 pb-8 gap-6"
    >
      <View className="gap-2">
        <TextInput
          multiline
          accessibilityLabel={gt`Thread note`}
          value={body}
          maxLength={THREAD_NOTE_MAX_LENGTH}
          placeholder={gt`Write anything worth keeping. Link a thread with [[its title]].`}
          textAlignVertical="top"
          className="min-h-32 rounded-xl bg-subtle px-4 py-3 text-base"
          onChangeText={(text) => {
            draftRef.current = text;
            setDraft(text);
            if (timerRef.current !== null) clearTimeout(timerRef.current);
            timerRef.current = setTimeout(() => void save(), SAVE_DELAY_MS);
          }}
          onBlur={() => {
            if (timerRef.current !== null) void save();
          }}
        />
        {query.error !== null && snapshot === null ? (
          <Text className="text-xs text-danger-foreground">{query.error}</Text>
        ) : null}
      </View>

      {links.length > 0 ? (
        <View className="gap-1">
          <Text className="text-xs font-t3-medium text-foreground-muted">
            <T>Links</T>
          </Text>
          {links.map((link) => (
            <Pressable
              key={link.title}
              accessibilityRole="button"
              disabled={link.target === null}
              className="flex-row items-center gap-2 py-1.5"
              onPress={() => {
                if (link.target !== null) openThread({ environmentId, threadId: link.target.id });
              }}
            >
              <SymbolView name="link" size={12} tintColorClassName="accent-foreground-muted" />
              <Text
                className={link.target === null ? "text-sm text-foreground-muted" : "text-sm"}
                numberOfLines={1}
              >
                {link.target === null
                  ? gt`${{ title: link.title }} (no thread with this title)`
                  : link.target.title}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      <View className="gap-1">
        <Text className="text-xs font-t3-medium text-foreground-muted">
          <T>Pinned messages</T>
        </Text>
        {snapshot === null || snapshot.pins.length === 0 ? (
          <Text className="text-sm text-foreground-muted">
            <T>Pin messages from the web or desktop app to keep them here.</T>
          </Text>
        ) : (
          snapshot.pins.map((pin) => (
            <View key={pin.messageId} className="flex-row items-start gap-2 py-1.5">
              <SymbolView
                name={pin.role === "assistant" ? "text.bubble" : "person.crop.circle"}
                size={12}
                tintColorClassName="accent-foreground-muted"
              />
              <Text className="flex-1 text-sm" numberOfLines={3}>
                {pin.excerpt.length > 0 ? pin.excerpt : gt`Message with no text`}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Unpin message`}
                hitSlop={8}
                onPress={() =>
                  void unpin({ environmentId, input: { threadId, messageId: pin.messageId } })
                }
              >
                <SymbolView
                  name="pin.slash"
                  size={14}
                  tintColorClassName="accent-foreground-muted"
                />
              </Pressable>
            </View>
          ))
        )}
      </View>

      {snapshot !== null && snapshot.backlinks.length > 0 ? (
        <View className="gap-1">
          <Text className="text-xs font-t3-medium text-foreground-muted">
            <T>Linked from</T>
          </Text>
          {snapshot.backlinks.map((backlink) => (
            <Pressable
              key={backlink.threadId}
              accessibilityRole="button"
              className="flex-row items-center gap-2 py-1.5"
              onPress={() => openThread({ environmentId, threadId: backlink.threadId })}
            >
              <SymbolView name="link" size={12} tintColorClassName="accent-foreground-muted" />
              <Text className="text-sm" numberOfLines={1}>
                {backlink.title}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </FitSheet>
  );
}
