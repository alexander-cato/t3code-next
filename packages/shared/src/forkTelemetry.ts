const UPSTREAM_DOMAINS = ["t3.codes", "pinglabs.workers.dev", "o.expo.dev"];

const UPSTREAM_AXIOM_DATASET =
  /^t3-code-(?:relay-traces|mobile-(?:traces|logs|metrics))(?:-(?:prod|production|dev|nightly|preview|pr-\d+))?$/i;

export function parseForkTelemetryUrl(value: string | undefined): URL | undefined {
  if (!value?.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    const host = url.hostname.replace(/\.+$/, "");
    if (
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      host === "invalid" ||
      host.endsWith(".invalid") ||
      UPSTREAM_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`))
    ) {
      return undefined;
    }
    return url;
  } catch {
    return undefined;
  }
}

export function isForkOtlpEndpoint(
  value: string,
  headers: Readonly<Record<string, string>> | undefined,
): boolean {
  const url = parseForkTelemetryUrl(value);
  if (!url) return false;
  const hasUpstreamDatasetHeader = Object.entries(headers ?? {}).some(
    ([key, dataset]) =>
      key.toLowerCase() === "x-axiom-dataset" && UPSTREAM_AXIOM_DATASET.test(dataset.trim()),
  );
  return (
    !hasUpstreamDatasetHeader &&
    !url.pathname.split("/").some((part) => UPSTREAM_AXIOM_DATASET.test(part))
  );
}

export function resolveForkTracingConfig(config: {
  readonly tracesUrl?: string | null | undefined;
  readonly tracesDataset?: string | null | undefined;
  readonly tracesToken?: string | null | undefined;
}) {
  const url = parseForkTelemetryUrl(config.tracesUrl ?? undefined);
  const tracesDataset = config.tracesDataset?.trim();
  const tracesToken = config.tracesToken?.trim();
  return url?.protocol === "https:" &&
    tracesDataset &&
    tracesToken &&
    isForkOtlpEndpoint(url.href, { "x-axiom-dataset": tracesDataset })
    ? { tracesUrl: url.href, tracesDataset, tracesToken }
    : null;
}
