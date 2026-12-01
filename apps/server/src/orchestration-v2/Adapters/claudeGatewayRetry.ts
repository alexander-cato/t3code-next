export const CLAUDE_GATEWAY_RETRY_DELAYS = [5_000, 15_000, 45_000] as const;

export function isClaudeCloudflareRejection(status: number | null | undefined, text: string) {
  return (
    status === 403 &&
    /\bcloudflare\b/i.test(text) &&
    /<!doctype html|<html\b|\bcf-ray\b|\bcloudflare ray id\b/i.test(text)
  );
}
