import type { DeviceHostSummary, DevicePlatform } from "@t3tools/contracts/device";
import {
  Camera,
  ChevronLeft,
  Home,
  Keyboard,
  Box,
  Maximize,
  MoreHorizontal,
  PictureInPicture2,
  Power,
  RotateCcw,
  SlidersHorizontal,
  Smartphone,
  Square,
  Type,
  X,
  MoonIcon,
  SunIcon,
} from "lucide-react";
import { T, useGT, useMessages, msg } from "gt-react";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuTrigger,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
} from "~/components/ui/menu";
import {
  PreviewControlsRail,
  PreviewRailButton as RailButton,
} from "../preview/PreviewControlsRail";
import { preloadThreadPreviewMiniPlayer } from "../preview/ThreadPreviewMiniPlayerHost";
import type { DeviceStreamHandle, DeviceViewControls } from "./DeviceStreamView";
import type { DeviceControls } from "./useDeviceControls";

export function DeviceControlsRail(props: {
  platform: DevicePlatform;
  hostKind: DeviceHostSummary["kind"] | undefined;
  handle: DeviceStreamHandle | null;
  view: DeviceViewControls;
  controls: DeviceControls;
  screenshotPending: boolean;
  onScreenshot: () => void;
  toolsOpen: boolean;
  onTools: () => void;
  onFloat: () => void;
  onClose: () => void;
  onPowerOff: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { view, handle, controls } = props;
  const popupSide = "left";
  const settings = controls.detail?.settings;
  const inputDisabled = !handle?.inputConnected;
  const runsHostCommands = props.hostKind === "local" || props.hostKind === "ssh";
  const nextAppearance = settings?.appearance === "dark" ? "light" : "dark";
  return (
    <PreviewControlsRail label={gt`Device controls`} overlays={view.foldingControls}>
      <RailButton
        tooltipSide={popupSide}
        label={gt({ context: "device home button" })`Home`}
        disabled={inputDisabled}
        onClick={() => handle?.pressButton("home")}
      >
        <Home />
      </RailButton>
      {props.platform === "android" ? (
        <>
          <RailButton
            tooltipSide={popupSide}
            label={gt({ context: "device back button" })`Back`}
            disabled={inputDisabled}
            onClick={() => handle?.pressButton("back")}
          >
            <ChevronLeft />
          </RailButton>
          <RailButton
            tooltipSide={popupSide}
            label={gt({ context: "Android recent apps button" })`Recents`}
            disabled={inputDisabled}
            onClick={() => handle?.pressButton("recents")}
          >
            <Square />
          </RailButton>
          {runsHostCommands ? (
            <Menu>
              <SharedTooltipTrigger
                side={popupSide}
                label={gt`Rotate device`}
                render={
                  <MenuTrigger
                    render={
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={gt`Rotate device`}
                        disabled={controls.disabled}
                      />
                    }
                  />
                }
              >
                <RotateCcw />
              </SharedTooltipTrigger>
              <MenuPopup side={popupSide}>
                <MenuItem
                  onClick={() => void controls.act({ type: "setOrientation", value: "portrait" })}
                >
                  <T>Portrait</T>
                </MenuItem>
                <MenuItem
                  onClick={() =>
                    void controls.act({ type: "setOrientation", value: "landscape_left" })
                  }
                >
                  <T>Landscape</T>
                </MenuItem>
              </MenuPopup>
            </Menu>
          ) : null}
        </>
      ) : props.hostKind === "simlock" ? null : (
        <RailButton
          tooltipSide={popupSide}
          label={gt`Rotate device`}
          disabled={inputDisabled || !!view.keyboard?.attached}
          onClick={() => handle?.rotate()}
        >
          <RotateCcw />
        </RailButton>
      )}
      {runsHostCommands ? (
        <>
          <RailDivider />
          <RailButton
            tooltipSide={popupSide}
            label={
              nextAppearance === "light"
                ? gt`Switch device to light mode`
                : gt`Switch device to dark mode`
            }
            disabled={controls.disabled || !settings?.appearance}
            onClick={() => void controls.act({ type: "setAppearance", value: nextAppearance })}
          >
            {settings?.appearance === "dark" ? <SunIcon /> : <MoonIcon />}
          </RailButton>
          <Menu>
            <SharedTooltipTrigger
              side={popupSide}
              label={gt`Device text size`}
              render={
                <MenuTrigger
                  render={
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={gt`Device text size`}
                      disabled={controls.disabled || !settings?.textSize}
                    />
                  }
                />
              }
            >
              <Type />
            </SharedTooltipTrigger>
            <MenuPopup side={popupSide} className="min-w-40">
              <MenuRadioGroup
                value={settings?.textSize ?? ""}
                onValueChange={(value) => {
                  if (
                    value === "small" ||
                    value === "default" ||
                    value === "large" ||
                    value === "extra-large"
                  )
                    void controls.act({ type: "setTextSize", value });
                }}
              >
                {(
                  [
                    ["small", msg("Small")],
                    ["default", msg("Default")],
                    ["large", msg("Large")],
                    ["extra-large", msg("Extra large")],
                  ] as const
                ).map(([value, label]) => (
                  <MenuRadioItem key={value} value={value}>
                    <span className="flex items-center gap-2">
                      <span className="flex-1">{m(label)}</span>
                      <MenuRadioItemIndicator />
                    </span>
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
          <RailButton
            tooltipSide={popupSide}
            label={gt`Device tools`}
            pressed={props.toolsOpen}
            onClick={props.onTools}
          >
            <SlidersHorizontal />
          </RailButton>
        </>
      ) : null}
      {props.hostKind === "simlock" ? null : (
        <RailButton
          tooltipSide={popupSide}
          label={props.screenshotPending ? gt`Capturing screenshot` : gt`Save screenshot`}
          disabled={!view.streaming || props.screenshotPending}
          onClick={props.onScreenshot}
        >
          <Camera />
        </RailButton>
      )}
      <RailButton
        tooltipSide={popupSide}
        label={props.hostKind === "simlock" ? gt`Return device to the pool` : gt`Power off device`}
        onClick={props.onPowerOff}
      >
        <Power />
      </RailButton>
      <Menu>
        <SharedTooltipTrigger
          side={popupSide}
          label={gt`More device actions`}
          render={
            <MenuTrigger
              render={
                <Button size="icon-sm" variant="ghost" aria-label={gt`More device actions`} />
              }
            />
          }
        >
          <MoreHorizontal />
        </SharedTooltipTrigger>
        <MenuPopup side={popupSide} align="end">
          <MenuItem
            onPointerEnter={preloadThreadPreviewMiniPlayer}
            onFocus={preloadThreadPreviewMiniPlayer}
            onClick={props.onFloat}
          >
            <PictureInPicture2 />
            <T>Float device over chat</T>
          </MenuItem>
          <MenuItem onClick={props.onClose}>
            <X />
            <T>Close device panel</T>
          </MenuItem>
        </MenuPopup>
      </Menu>
      <RailDivider />
      <RailButton
        tooltipSide={popupSide}
        label={gt`3D view`}
        pressed={view.phone}
        disabled={!view.streaming || !!view.phoneUnavailableReason}
        description={view.phoneUnavailableReason ?? undefined}
        onClick={view.showPhone}
      >
        <Box />
      </RailButton>
      <RailButton
        tooltipSide={popupSide}
        label={gt`Flat view`}
        pressed={!view.phone}
        disabled={!view.streaming}
        onClick={view.showFlat}
      >
        <Smartphone />
      </RailButton>
      {view.keyboard ? (
        <RailButton
          tooltipSide={popupSide}
          label={view.keyboard.attached ? gt`Detach Magic Keyboard` : gt`Attach Magic Keyboard`}
          pressed={view.keyboard.attached}
          onClick={view.keyboard.toggle}
        >
          <Keyboard />
        </RailButton>
      ) : null}
      {view.phone ? (
        <RailButton tooltipSide={popupSide} label={gt`Restore 3D view`} onClick={view.resetView}>
          <Maximize />
        </RailButton>
      ) : null}
    </PreviewControlsRail>
  );
}

function RailDivider() {
  return <div aria-hidden className="my-1 h-px w-5 shrink-0 bg-border/70" />;
}
