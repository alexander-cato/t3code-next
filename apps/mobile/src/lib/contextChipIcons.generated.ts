import type { ImageSourcePropType } from "react-native";

export const CONTEXT_CHIP_ICON_SOURCES = {
  "app-window": require("../../assets/context-chip-icons/app-window.png"),
  bot: require("../../assets/context-chip-icons/bot.png"),
  circle: require("../../assets/context-chip-icons/circle.png"),
  "circle-alert": require("../../assets/context-chip-icons/circle-alert.png"),
  "circle-check": require("../../assets/context-chip-icons/circle-check.png"),
  "circle-dashed": require("../../assets/context-chip-icons/circle-dashed.png"),
  "circle-dot-dashed": require("../../assets/context-chip-icons/circle-dot-dashed.png"),
  "circle-x": require("../../assets/context-chip-icons/circle-x.png"),
  compass: require("../../assets/context-chip-icons/compass.png"),
  eye: require("../../assets/context-chip-icons/eye.png"),
  "file-diff": require("../../assets/context-chip-icons/file-diff.png"),
  film: require("../../assets/context-chip-icons/film.png"),
  "flask-conical": require("../../assets/context-chip-icons/flask-conical.png"),
  "git-merge": require("../../assets/context-chip-icons/git-merge.png"),
  "git-pull-request-arrow": require("../../assets/context-chip-icons/git-pull-request-arrow.png"),
  "git-pull-request-closed": require("../../assets/context-chip-icons/git-pull-request-closed.png"),
  "git-pull-request-draft": require("../../assets/context-chip-icons/git-pull-request-draft.png"),
  hourglass: require("../../assets/context-chip-icons/hourglass.png"),
  image: require("../../assets/context-chip-icons/image.png"),
  "loader-circle": require("../../assets/context-chip-icons/loader-circle.png"),
  lock: require("../../assets/context-chip-icons/lock.png"),
  "message-circle": require("../../assets/context-chip-icons/message-circle.png"),
  "message-circle-question-mark": require("../../assets/context-chip-icons/message-circle-question-mark.png"),
  "messages-square": require("../../assets/context-chip-icons/messages-square.png"),
  "mouse-pointer-click": require("../../assets/context-chip-icons/mouse-pointer-click.png"),
  "octagon-x": require("../../assets/context-chip-icons/octagon-x.png"),
  "package-check": require("../../assets/context-chip-icons/package-check.png"),
  server: require("../../assets/context-chip-icons/server.png"),
  "shield-alert": require("../../assets/context-chip-icons/shield-alert.png"),
  skill: require("../../assets/context-chip-icons/skill.png"),
  terminal: require("../../assets/context-chip-icons/terminal.png"),
  "triangle-alert": require("../../assets/context-chip-icons/triangle-alert.png"),
} as const satisfies Readonly<Record<string, ImageSourcePropType>>;

export const PROVIDER_CHIP_ICONS: Readonly<
  Record<
    string,
    {
      readonly source: ImageSourcePropType;
      readonly tintsIcon: boolean;
      readonly accent?: string;
    }
  >
> = {
  claudeAgent: {
    source: require("../../assets/context-chip-icons/provider-claudeAgent.png"),
    tintsIcon: false,
    accent: "#D97757",
  },
  codex: {
    source: require("../../assets/context-chip-icons/provider-codex.png"),
    tintsIcon: true,
  },
  cursor: {
    source: require("../../assets/context-chip-icons/provider-cursor.png"),
    tintsIcon: true,
  },
  devin: {
    source: require("../../assets/context-chip-icons/provider-devin.png"),
    tintsIcon: true,
  },
  fx: {
    source: require("../../assets/context-chip-icons/provider-fx.png"),
    tintsIcon: true,
  },
  githubCopilot: {
    source: require("../../assets/context-chip-icons/provider-githubCopilot.png"),
    tintsIcon: true,
  },
  kiro: {
    source: require("../../assets/context-chip-icons/provider-kiro.png"),
    tintsIcon: false,
    accent: "#9046FF",
  },
  muse: {
    source: require("../../assets/context-chip-icons/provider-muse.png"),
    tintsIcon: false,
    accent: "#0081fb",
  },
  opencode: {
    source: require("../../assets/context-chip-icons/provider-opencode.png"),
    tintsIcon: true,
  },
  pi: {
    source: require("../../assets/context-chip-icons/provider-pi.png"),
    tintsIcon: true,
  },
  antigravity: {
    source: require("../../assets/antigravity.png"),
    tintsIcon: false,
    accent: "#5b87bf",
  },
};
