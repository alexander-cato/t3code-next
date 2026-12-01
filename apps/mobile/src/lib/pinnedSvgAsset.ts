import { readBoundedAssetBytes, withAssetBody } from "./assetBody";

const MAX_SVG_BYTES = 8 * 1024 * 1024;

export async function readPinnedSvg(uri: string, signal: AbortSignal): Promise<string> {
  return withAssetBody(uri, { signal, pinnedPrefixBytes: MAX_SVG_BYTES + 1 }, async (response) => {
    const bytes = await readBoundedAssetBytes(response.body, MAX_SVG_BYTES, signal);
    if (bytes === null) throw new Error("SVG exceeds the preview limit.");
    return new TextDecoder().decode(bytes);
  });
}

export async function readPinnedSvgImageDocument(
  uri: string,
  signal: AbortSignal,
): Promise<string> {
  const xml = await readPinnedSvg(uri, signal);
  const image = `data:image/svg+xml,${encodeURIComponent(xml)}`;
  // Load SVG as an image to keep its scripts, navigation and subresources inactive.
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:"><img src="${image}" alt="">`;
}
