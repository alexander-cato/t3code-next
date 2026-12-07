import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import {
  hasDesktopNotifications,
  hasNotificationSound,
  NOTIFICATION_MODE_LABELS,
  playNotificationSound,
  setCustomNotificationSound,
  type NotificationSoundCategory,
  unlockNotificationAudio,
} from "../../threadNotifications";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function NotificationSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const mode = useScopedSettings((settings) => settings.notificationMode);
  const volume = useScopedSettings((settings) => settings.notificationSoundVolume);
  const disabledSounds = useScopedSettings((settings) => settings.disabledNotificationSounds);
  const updateSettings = useUpdateScopedSettings();
  const [permissionMessage, setPermissionMessage] = useState<string | null>(null);
  const [requesting, setRequesting] = useState(false);
  const [soundMessage, setSoundMessage] = useState<string | null>(null);
  const [savingSound, setSavingSound] = useState(false);

  const changeSound = async (kind: NotificationSoundCategory, file: File | null) => {
    setSoundMessage(null);
    setSavingSound(true);
    const result = await settlePromise(() => setCustomNotificationSound(kind, file));
    setSavingSound(false);
    if (result._tag === "Failure") {
      setSoundMessage(gt("Choose a playable audio file under 5 MiB."));
      return;
    }
    setSoundMessage(file ? gt("Custom sound saved.") : gt("Default sound restored."));
    if (file) void playNotificationSound(kind, () => true, volume);
  };

  return (
    <>
      <SettingsRow
        {...searchableSetting("thread-notifications")}
        description={
          permissionMessage ??
          gt(
            "System alerts when a thread finishes, fails, or needs input or approval. Applies to this device while CCode is open.",
          )
        }
        control={
          <Select
            value={mode}
            disabled={requesting}
            onValueChange={async (value) => {
              if (
                value !== "off" &&
                value !== "notifications" &&
                value !== "sound" &&
                value !== "notifications-and-sound"
              )
                return;
              setPermissionMessage(null);
              if (hasNotificationSound(value)) unlockNotificationAudio();
              if (hasDesktopNotifications(value)) {
                if (typeof Notification === "undefined" || !window.isSecureContext) {
                  setPermissionMessage(
                    gt(
                      "Notifications need a supported browser over HTTPS, or the desktop app. Sound only is still available.",
                    ),
                  );
                  return;
                }
                setRequesting(true);
                const permission = await settlePromise(() => Notification.requestPermission());
                setRequesting(false);
                if (permission._tag === "Failure") {
                  setPermissionMessage(
                    gt(
                      "Notifications are unavailable in this browser. Sound only is still available.",
                    ),
                  );
                  return;
                }
                if (permission.value !== "granted") {
                  setPermissionMessage(
                    gt(
                      "Allow notifications in your browser or system settings, then choose this option again. Sound only is still available.",
                    ),
                  );
                  return;
                }
              }
              updateSettings({ notificationMode: value });
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full sm:w-56"
              aria-label={gt("Thread notifications")}
            >
              <SelectValue>{m(NOTIFICATION_MODE_LABELS[mode])}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {Object.entries(NOTIFICATION_MODE_LABELS).map(([value, label]) => (
                <SelectItem key={value} hideIndicator value={value}>
                  {m(label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      {hasNotificationSound(mode) ? (
        <>
          <SettingsRow
            title={gt("Notification sound volume")}
            control={
              <label className="flex items-center gap-2">
                <input
                  aria-label={gt("Notification sound volume")}
                  type="range"
                  min={0}
                  max={100}
                  value={volume}
                  onChange={(event) =>
                    updateSettings({ notificationSoundVolume: event.currentTarget.valueAsNumber })
                  }
                />
                <span className="w-10 text-end text-xs tabular-nums">{volume}%</span>
              </label>
            }
          />
          {(["completion", "input"] as const).map((kind) => {
            const label = kind === "completion" ? gt("Completion sound") : gt("Attention sound");
            return (
              <SettingsRow
                key={kind}
                title={label}
                control={
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <Switch
                      checked={!disabledSounds.includes(kind)}
                      aria-label={label}
                      onCheckedChange={(checked) =>
                        updateSettings({
                          disabledNotificationSounds: checked
                            ? disabledSounds.filter((entry) => entry !== kind)
                            : [...disabledSounds, kind],
                        })
                      }
                    />
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={savingSound}
                      onClick={(event) => {
                        event.currentTarget.parentElement
                          ?.querySelector<HTMLInputElement>('input[type="file"]')
                          ?.click();
                      }}
                    >
                      {gt("Choose sound")}
                    </Button>
                    <input
                      type="file"
                      accept="audio/*"
                      hidden
                      onChange={(event) => {
                        const file = event.currentTarget.files?.[0];
                        event.currentTarget.value = "";
                        if (file) void changeSound(kind, file);
                      }}
                    />
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={savingSound}
                      onClick={() => void changeSound(kind, null)}
                    >
                      {gt("Use default sound")}
                    </Button>
                  </div>
                }
              />
            );
          })}
          {soundMessage ? (
            <p role="status" className="px-3 text-xs text-muted-foreground">
              {soundMessage}
            </p>
          ) : null}
        </>
      ) : null}
    </>
  );
}
