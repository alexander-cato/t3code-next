import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import { useEnvironmentPresentation } from "../state/presentation";
import { useEnvironmentQuery } from "../state/query";
import { resolveMobileMarkdownMediaSource } from "../lib/markdownMediaSource";
import { resolveEnvironmentAssetUrl } from "../lib/environmentAssetUrl";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { MarkdownImageSourceResolver } from "./SelectableMarkdownText.types";
import { normalizeNativeMarkdownUrl } from "../lib/markdownLinks";
import { useCallback, useLayoutEffect, useRef } from "react";
import * as Option from "effect/Option";

import { useMessages } from "gt-react-native";

import { acquireAssetFile, type AssetFileLease } from "../lib/pinnedAssetFile";
import { isPinnedTlsAddress } from "./pinnedTlsAddress";
import { assetEnvironment } from "../state/assets";
import { environmentSession, usePreparedConnection } from "../state/session";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";

export function useMarkdownImageSource(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly workspaceRoot: string | null;
  readonly captured?: boolean;
}): MarkdownImageSourceResolver {
  const m = useMessages();
  const { environmentId, threadId, workspaceRoot, captured } = props;
  const connection = usePreparedConnection(environmentId);
  const environment = useEnvironmentPresentation(environmentId);
  const connectionPhase = environment.presentation?.connection.phase;
  const session = useEnvironmentQuery(environmentSession.sessionStateAtom(environmentId));
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: environment.isReady,
      connection: environment.presentation?.connection ?? null,
      session: session.data,
      sessionError: session.error,
    },
    m,
  );
  const httpBaseUrl = Option.isSome(connection) ? connection.value.httpBaseUrl : null;
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, { reportFailure: false });
  const scopeKey =
    httpBaseUrl !== null && isPinnedTlsAddress(httpBaseUrl)
      ? JSON.stringify([
          environmentId,
          threadId,
          workspaceRoot,
          httpBaseUrl,
          captured,
          fileAccess.canReadFiles,
        ])
      : null;
  const scope = useRef<{
    readonly key: string;
    readonly controller: AbortController;
    readonly files: Map<string, Promise<AssetFileLease | null>>;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Holds files read by the native Markdown view until this source changes or unmounts.
  useLayoutEffect(() => {
    if (scopeKey === null) return;
    const current = {
      key: scopeKey,
      controller: new AbortController(),
      files: new Map<string, Promise<AssetFileLease | null>>(),
    };
    scope.current = current;
    return () => {
      scope.current = null;
      current.controller.abort();
      for (const file of current.files.values()) {
        void file.then(
          (lease) => lease?.dispose(),
          () => undefined,
        );
      }
    };
  }, [scopeKey]);

  return useCallback(
    async (image) => {
      const media = resolveMobileMarkdownMediaSource(image.href, {
        threadId: threadId ?? undefined,
        workspaceRoot,
        imageEmbed: true,
      });
      if (media?.access === "direct") return { uri: normalizeNativeMarkdownUrl(media.uri) };
      if (
        captured ||
        !fileAccess.canReadFiles ||
        media === null ||
        media.access === "unavailable" ||
        httpBaseUrl === null ||
        connectionPhase === "offline" ||
        connectionPhase === "error" ||
        connectionPhase === "unsupported" ||
        connectionPhase === "reconnecting"
      )
        throw new Error("Markdown image is unavailable");
      const current = scope.current?.key === scopeKey ? scope.current : null;
      const result = await createUrl(
        { environmentId, input: { resource: media.resource } },
        current ? { signal: current.controller.signal } : undefined,
      );
      if (result._tag !== "Success") throw new Error("Could not authorize Markdown image");
      const uri = resolveEnvironmentAssetUrl(httpBaseUrl, result.value.relativeUrl);
      if (uri === null) throw new Error("Markdown image URL is invalid");
      if (!isPinnedTlsAddress(uri)) return { uri };
      if (current === null || current.controller.signal.aborted) {
        throw new Error("Markdown image is unavailable");
      }
      let loading = current.files.get(uri);
      if (!loading) {
        loading = acquireAssetFile(uri, current.controller.signal);
        current.files.set(uri, loading);
        void loading.catch(() => current.files.delete(uri));
      }
      const file = await loading;
      if (!file || current.controller.signal.aborted)
        throw new Error("Markdown image is unavailable");
      return { uri: file.uri };
    },
    [
      captured,
      fileAccess.canReadFiles,
      connectionPhase,
      createUrl,
      environmentId,
      httpBaseUrl,
      scopeKey,
      threadId,
      workspaceRoot,
    ],
  );
}
