import { useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { WebView } from "react-native-webview";

import {
  loadProtectedDocument,
  type ProtectedDocumentKind,
} from "../../lib/protectedDocumentPreview";
import { FilePreviewLoading, FilePreviewNotice } from "./FilePreviewFeedback";

const protectedDocument = Atom.family(
  (target: { readonly uri: string; readonly kind: ProtectedDocumentKind }) =>
    Atom.make(
      Effect.promise((signal) =>
        loadProtectedDocument(target.uri, target.kind, signal).catch(() => null),
      ),
    ),
);

export function ProtectedDocumentPreview(props: {
  readonly uri: string;
  readonly kind: ProtectedDocumentKind;
  readonly title: string;
  readonly onLoad?: (() => void) | undefined;
  readonly onLoadError?: (() => void) | undefined;
}) {
  const gt = useGT();
  const document = useAtomValue(protectedDocument({ uri: props.uri, kind: props.kind }));
  const [failed, setFailed] = useState(false);
  const unavailable = failed || (document._tag === "Success" && document.value === null);
  const notifyLoadError = useEffectEvent(() => props.onLoadError?.());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Lets the host re-mint an expired asset URL.
  useEffect(() => {
    if (unavailable) notifyLoadError();
  }, [unavailable]);
  if (document._tag !== "Success") return <FilePreviewLoading message={gt`Loading file...`} />;
  if (unavailable || document.value === null) {
    return (
      <FilePreviewNotice title={gt`No preview for this file`}>
        {gt`The file could not be rendered.`}
      </FilePreviewNotice>
    );
  }
  return (
    <WebView
      source={{ html: document.value }}
      originWhitelist={["*"]}
      accessibilityLabel={props.title}
      allowFileAccess={false}
      allowFileAccessFromFileURLs={false}
      allowUniversalAccessFromFileURLs={false}
      mixedContentMode="never"
      setSupportMultipleWindows={false}
      onShouldStartLoadWithRequest={({ url }) => url === "about:blank"}
      onMessage={(event) => {
        if (event.nativeEvent.data === "unavailable") setFailed(true);
      }}
      onLoad={() => props.onLoad?.()}
      onError={() => setFailed(true)}
      style={{ flex: 1, backgroundColor: "transparent" }}
    />
  );
}
