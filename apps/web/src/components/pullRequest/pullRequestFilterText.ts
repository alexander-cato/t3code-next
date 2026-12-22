import { graphemePrefix } from "@t3tools/shared/graphemes";

export const PULL_REQUEST_FILTER_TEXT_MAX = 200;

export const boundPullRequestFilterText = (value: string) =>
  graphemePrefix(value, PULL_REQUEST_FILTER_TEXT_MAX);
