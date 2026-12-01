import { ARCHIVE_MAX_BYTES, boundedZip } from "@t3tools/client-runtime/zip/bounded-zip";
import * as Base64 from "effect/encoding/Base64";

import { isPinnedTlsAddress } from "../native/pinnedTlsAddress";
import { readBoundedAssetBytes, withAssetBody } from "./assetBody";

const MARKUP_MAX_TAGS = 100_000;
const HTML_MAX_BYTES = 8 * 1024 * 1024;
const EPUB_CONTENT_MAX_BYTES = 16 * 1024 * 1024;
const EPUB_IMAGE_MAX_BYTES = 1024 * 1024;
const rasterTypes: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

export type ProtectedDocumentKind = "html" | "epub";

type PreviewContent =
  | { readonly html: string }
  | { readonly parts: Record<string, string>; readonly images: Record<string, string> };

const renderer = String.raw`
const main = document.querySelector("main");
const allowed = new Set("a abbr address article aside b blockquote br caption cite code dd del details div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img kbd li main mark ol p pre q rp rt ruby s samp section small span strong sub summary sup table tbody td th thead tfoot tr u ul var".split(" "));
const omit = new Set(["script", "style", "head", "iframe", "object", "embed", "template", "noscript", "svg", "math"]);
const root = "https://epub.invalid/";
let remaining = 100000;

function archivePath(base, reference) {
  if (!reference || /^\s*(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(reference) || reference.includes("\\")) return null;
  try {
    const url = new URL(reference, root + base);
    if (url.origin + "/" !== root) return null;
    return decodeURIComponent(url.pathname.slice(1));
  } catch {
    return null;
  }
}

function copy(node, destination, base, depth) {
  if (depth > 96 || --remaining < 0) return;
  if (node.nodeType === 3) {
    destination.append(document.createTextNode(node.nodeValue));
    return;
  }
  if (node.nodeType !== 1 || omit.has(node.localName)) return;
  const name = node.localName;
  if (!allowed.has(name)) {
    for (const child of node.childNodes) copy(child, destination, base, depth + 1);
    return;
  }
  const target = document.createElement(name);
  for (const key of ["alt", "dir", "lang", "title", "colspan", "rowspan"]) {
    if (node.hasAttribute(key)) target.setAttribute(key, node.getAttribute(key));
  }
  if (name === "img") {
    const src = node.getAttribute("src") || "";
    const path = archivePath(base, src);
    const embedded = contents.images && path ? contents.images[path] : null;
    if (typeof embedded === "string") target.src = embedded;
    else if (/^data:image\/(png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(src)) target.src = src;
    else return;
  }
  destination.append(target);
  for (const child of node.childNodes) copy(child, target, base, depth + 1);
}

function chapter(html, base) {
  const parsed = document.createElement("template");
  parsed.innerHTML = html;
  for (const child of parsed.content.childNodes) copy(child, main, base, 0);
}

function xml(path) {
  const source = contents.parts[path];
  if (typeof source !== "string" || /<!\s*(doctype|entity)\b/i.test(source)) throw new Error();
  const parsed = new DOMParser().parseFromString(source, "application/xml");
  if (parsed.getElementsByTagNameNS("*", "parsererror").length) throw new Error();
  return parsed;
}

function epub() {
  const container = xml("META-INF/container.xml");
  const path = archivePath("", container.getElementsByTagNameNS("*", "rootfile")[0]?.getAttribute("full-path"));
  if (!path) throw new Error();
  const book = xml(path);
  const manifest = new Map();
  for (const item of book.getElementsByTagNameNS("*", "item")) {
    if (!/^(application\/xhtml\+xml|text\/html)$/.test(item.getAttribute("media-type") || "")) continue;
    manifest.set(item.getAttribute("id"), archivePath(path, item.getAttribute("href")));
  }
  const seen = new Set();
  for (const item of book.getElementsByTagNameNS("*", "itemref")) {
    const part = manifest.get(item.getAttribute("idref"));
    if (!part || seen.has(part) || typeof contents.parts[part] !== "string") continue;
    seen.add(part);
    chapter(contents.parts[part], part);
  }
}

try {
  if (typeof contents.html === "string") chapter(contents.html, "");
  else epub();
  if (!main.firstChild) throw new Error();
} catch {
  main.replaceChildren();
  window.ReactNativeWebView?.postMessage("unavailable");
}
`;

export function protectedDocumentHtml(content: PreviewContent): string {
  const serialized = JSON.stringify(content).replace(/</g, "\\u003c");
  // The only executable code is the renderer. Template contents stay inert until copied.
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:"><style>img{max-width:100%;height:auto}pre{white-space:pre-wrap}</style><main></main><script>const contents=${serialized};${renderer}</script>`;
}

async function epubContent(bytes: ArrayBuffer, signal: AbortSignal): Promise<PreviewContent> {
  const archive = await boundedZip(bytes, HTML_MAX_BYTES, {
    totalLimit: EPUB_CONTENT_MAX_BYTES,
    ratioFloor: 1024 * 1024,
    markupLimit: MARKUP_MAX_TAGS,
    signal,
  });
  const parts: Record<string, string> = Object.create(null);
  const images: Record<string, string> = Object.create(null);
  const decoder = new TextDecoder();
  for (const [path, entry] of archive) {
    signal.throwIfAborted();
    if (entry.directory) continue;
    const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
    if (/^(xml|opf|xhtml|html|htm)$/.test(extension)) {
      parts[path] = decoder.decode(entry.bytes);
    } else if (
      Object.hasOwn(rasterTypes, extension) &&
      entry.bytes.length <= EPUB_IMAGE_MAX_BYTES
    ) {
      images[path] = `data:${rasterTypes[extension]};base64,${Base64.encode(entry.bytes)}`;
    }
  }
  if (!Object.hasOwn(parts, "META-INF/container.xml"))
    throw new Error("EPUB container is missing.");
  return { parts, images };
}

export async function loadProtectedDocument(
  uri: string,
  kind: ProtectedDocumentKind,
  signal: AbortSignal,
) {
  if (!isPinnedTlsAddress(uri)) throw new Error("Expected a signed pinned TLS document.");
  const maxBytes = kind === "epub" ? ARCHIVE_MAX_BYTES : HTML_MAX_BYTES;
  const bytes = await withAssetBody(uri, { signal, pinnedPrefixBytes: maxBytes + 1 }, (response) =>
    readBoundedAssetBytes(response.body, maxBytes, signal),
  );
  if (bytes === null) throw new Error("Document exceeds the preview limit.");
  if (kind === "epub") return protectedDocumentHtml(await epubContent(bytes.buffer, signal));
  let tags = 0;
  for (const byte of bytes) {
    if (byte === 0x3c && ++tags > MARKUP_MAX_TAGS) {
      throw new Error("Document exceeds the preview markup limit.");
    }
  }
  return protectedDocumentHtml({ html: new TextDecoder().decode(bytes) });
}
