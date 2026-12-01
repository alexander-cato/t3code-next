import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Keyboard, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { enrollPinnedTlsEnvironment, pinnedTlsAvailable } from "../../connection/pinned-tls";
import { beginForegroundHandoff } from "../../lib/foreground-handoff";
import { useAtomCommand } from "../../state/use-atom-command";
import { ConnectionFormField } from "./ConnectionFormField";
import {
  isPinnedTlsCertificatePem,
  isPinnedTlsIdentityBase64,
  PINNED_TLS_CERTIFICATE_MAX_BYTES,
  PINNED_TLS_IDENTITY_MAX_BYTES,
  pinnedTlsEnrollmentReady,
} from "./pinnedTlsEnrollmentForm";
import { useConnectionController } from "./useConnectionController";

interface PickedFile {
  readonly name: string;
  readonly value: string;
}

type PickResult = PickedFile | "invalid" | "canceled";

async function pickEnrollmentFile(kind: "certificate" | "identity"): Promise<PickResult> {
  const { getDocumentAsync } = await import("expo-document-picker");
  const { File } = await import("expo-file-system");
  const endHandoff = beginForegroundHandoff();
  let result: Awaited<ReturnType<typeof getDocumentAsync>>;
  try {
    // A cache copy is readable on every platform; it is deleted as soon as it is read.
    result = await getDocumentAsync({ copyToCacheDirectory: true, multiple: false });
  } finally {
    endHandoff();
  }
  const asset = result.canceled ? undefined : result.assets[0];
  if (asset === undefined) return "canceled";
  const file = new File(asset.uri);
  try {
    const maxBytes =
      kind === "certificate" ? PINNED_TLS_CERTIFICATE_MAX_BYTES : PINNED_TLS_IDENTITY_MAX_BYTES;
    if ((asset.size ?? file.size ?? 0) > maxBytes) return "invalid";
    const value = kind === "certificate" ? await file.text() : await file.base64();
    const valid =
      kind === "certificate" ? isPinnedTlsCertificatePem(value) : isPinnedTlsIdentityBase64(value);
    return valid ? { name: asset.name, value } : "invalid";
  } finally {
    try {
      file.delete();
    } catch {
      // The OS may already have reclaimed the cache copy.
    }
  }
}

export function PinnedTlsEnrollmentRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { relayEnvironments } = useConnectionController();
  const environment = relayEnvironments.find(
    (entry) =>
      entry.environment.environmentId === route.params.environmentId &&
      entry.environment.transport === "pinned_tls",
  )?.environment;

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <AppBar title={gt("Enroll device")} onClose={() => navigation.goBack()} />
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerStyle={{
          gap: 20,
          paddingHorizontal: 20,
          paddingTop: 16,
          paddingBottom: Math.max(insets.bottom, 18) + 18,
        }}
      >
        {!pinnedTlsAvailable ? (
          <Text className="px-2 text-sm leading-normal text-foreground-muted">
            {gt(
              "This build of the app cannot connect through pinned TLS. Update the app, or use a device running Android 10 or later.",
            )}
          </Text>
        ) : environment === undefined ? (
          <Text className="px-2 text-sm leading-normal text-foreground-muted">
            {gt(
              "This environment is no longer listed by {product}. Refresh your environments and try again.",
              { product: "T3 Connect" },
            )}
          </Text>
        ) : (
          <EnrollmentForm environment={environment} onEnrolled={() => navigation.goBack()} />
        )}
      </ScrollView>
    </View>
  );
}

function EnrollmentForm(props: {
  readonly environment: RelayClientEnvironmentRecord;
  readonly onEnrolled: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const enroll = useAtomCommand(enrollPinnedTlsEnvironment, { reportFailure: false });
  const [certificate, setCertificate] = useState<PickedFile | null>(null);
  const [identity, setIdentity] = useState<PickedFile | null>(null);
  const [password, setPassword] = useState("");
  const [pairingUrl, setPairingUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const pendingEnrollment = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel the in-flight native request when leaving enrollment.
  useEffect(() => () => pendingEnrollment.current?.abort(), []);
  const label = props.environment.label;
  const ready = pinnedTlsEnrollmentReady({
    certificatePem: certificate?.value ?? null,
    identityBase64: identity?.value ?? null,
    password,
    pairingUrl,
  });

  const pick = async (kind: "certificate" | "identity") => {
    setFailure(null);
    let picked: PickResult;
    try {
      picked = await pickEnrollmentFile(kind);
    } catch {
      setFailure(gt("Could not read that file."));
      return;
    }
    if (picked === "canceled") return;
    if (picked === "invalid") {
      setFailure(
        kind === "certificate"
          ? gt("Choose the PEM file that holds only the environment’s public certificate.")
          : gt("Choose this device’s PKCS#12 identity file (.p12 or .pfx)."),
      );
      return;
    }
    if (kind === "certificate") setCertificate(picked);
    else setIdentity(picked);
  };

  const submit = async (secret: string) => {
    if (pendingEnrollment.current !== null || certificate === null || identity === null || !ready)
      return;
    const controller = new AbortController();
    pendingEnrollment.current = controller;
    // The password lives only in this field; enrollment hands it to the secure store.
    setPassword("");
    Keyboard.dismiss();
    setBusy(true);
    setFailure(null);
    const result = await enroll(
      {
        environment: props.environment,
        environmentCertificatePem: certificate.value,
        clientIdentityBase64: identity.value,
        clientIdentityPassword: secret,
        pairingUrl: pairingUrl.trim(),
      },
      { signal: controller.signal },
    );
    pendingEnrollment.current = null;
    if (controller.signal.aborted) return;
    setBusy(false);
    if (result._tag === "Success") {
      props.onEnrolled();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    setFailure(
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        gt("Could not enroll this device."),
    );
  };

  return (
    <>
      <Text className="px-2 text-sm leading-normal text-foreground-muted">
        {gt(
          "{environment} uses a pinned TLS tunnel. Choose the files its operator gave you over a trusted channel, such as AirDrop or a cable. This device never takes them from the tunnel.",
          { environment: label },
        )}
      </Text>

      <ListSection title={gt("Trust files")}>
        <ListRow
          label={gt("Environment certificate")}
          description={
            certificate?.name ?? gt("PEM file with the environment’s public certificate")
          }
          disabled={busy}
          onPress={() => void pick("certificate")}
        />
        <ListRow
          label={gt("Device identity")}
          description={
            identity?.name ?? gt("PKCS#12 file (.p12 or .pfx) with this device’s certificate")
          }
          disabled={busy}
          onPress={() => void pick("identity")}
        />
      </ListSection>

      <View className="gap-3">
        <SecretTextInput
          accessibilityLabel={gt("Identity password")}
          placeholder={gt("Identity password")}
          value={password}
          editable={!busy}
          returnKeyType="next"
          onChangeText={setPassword}
          onSubmitEditing={() => {}}
        />
        <ConnectionFormField
          label={gt("Pairing link")}
          placeholder="https://t3.example.com/pair#token=…"
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          editable={!busy}
          value={pairingUrl}
          onChangeText={setPairingUrl}
        />
      </View>

      {failure ? (
        <Text
          selectable
          accessibilityLiveRegion="polite"
          className="px-2 text-sm text-danger-foreground"
        >
          {failure}
        </Text>
      ) : null}

      <Button
        label={gt("Enroll", { $context: "verb, enrolls this device in a pinned TLS environment" })}
        tone="primary"
        fullWidth
        loading={busy}
        disabled={!ready}
        onPress={() => void submit(password)}
      />

      <Text className="px-2 text-xs leading-normal text-foreground-muted">
        {gt(
          "To revoke access, remove {environment} from this device, which deletes its identity here. To enroll again, ask the operator for a new pairing link. The operator cuts off a lost device by replacing the client CA.",
          { environment: label },
        )}
      </Text>
    </>
  );
}
