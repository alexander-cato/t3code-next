import { expect, it, vi } from "vite-plus/test";

import { protectedDocumentHtml } from "./protectedDocumentPreview";

function render(html: string) {
  const page = document.implementation.createHTMLDocument();
  page.documentElement.innerHTML = html;
  const send = vi.fn();
  const run = new Function(
    "document",
    "window",
    "DOMParser",
    page.querySelector("script")!.textContent!,
  );
  run(page, { ReactNativeWebView: { postMessage: send } }, DOMParser);
  return {
    content: page.querySelector("main")!,
    policy: page.querySelector('meta[http-equiv="Content-Security-Policy"]'),
    send,
  };
}

it("renders pinned HTML as static content and drops scripts, file paths and network URLs", () => {
  const { content, policy, send } = render(
    protectedDocumentHtml({
      html: `<h1 onclick="globalThis.leak()">Report</h1>
<a href="https://outside.example">External</a>
<img src="file:///private/path"><img src="https://outside.example/pixel">
<iframe srcdoc="<script>steal()</script>"></iframe>
<style>@import "https://outside.example/theme";</style><script>steal()</script>
<meta http-equiv="refresh" content="0;url=https://outside.example">
<img src="data:image/png;base64,AA==">`,
    }),
  );
  expect(content.querySelector("h1")?.outerHTML).toBe("<h1>Report</h1>");
  expect(content.querySelector("a")?.hasAttribute("href")).toBe(false);
  expect(content.querySelectorAll("iframe,style,meta,script")).toHaveLength(0);
  expect(Array.from(content.querySelectorAll("img"), (image) => image.getAttribute("src"))).toEqual(
    ["data:image/png;base64,AA=="],
  );
  expect(policy?.getAttribute("content")).toContain("default-src 'none'");
  expect(send).not.toHaveBeenCalled();
});

it("opens EPUB chapters in spine order and preserves embedded raster images", () => {
  const { content, send } = render(
    protectedDocumentHtml({
      parts: {
        "META-INF/container.xml":
          '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>',
        "OPS/book.opf": `<package xmlns="http://www.idpf.org/2007/opf"><manifest>
<item id="two" href="two.xhtml" media-type="application/xhtml+xml"/>
<item id="one" href="chapters/one.xhtml" media-type="application/xhtml+xml"/>
<item id="external" href="//outside.example/a.xhtml" media-type="application/xhtml+xml"/>
</manifest><spine><itemref idref="one"/><itemref idref="two"/><itemref idref="external"/></spine></package>`,
        "OPS/chapters/one.xhtml":
          '<h1>Chapter one</h1><img src="../image.png"><script>steal()</script>',
        "OPS/two.xhtml": "<h1>Chapter two</h1>",
      },
      images: { "OPS/image.png": "data:image/png;base64,AA==" },
    }),
  );
  expect(Array.from(content.querySelectorAll("h1"), (heading) => heading.textContent)).toEqual([
    "Chapter one",
    "Chapter two",
  ]);
  expect(content.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AA==");
  expect(content.querySelector("script")).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it("refuses EPUB metadata with an external entity", () => {
  const { content, send } = render(
    protectedDocumentHtml({
      parts: {
        "META-INF/container.xml": '<!DOCTYPE foobar SYSTEM "file:///private/a"><container/>',
      },
      images: {},
    }),
  );
  expect(content.childElementCount).toBe(0);
  expect(send).toHaveBeenCalledWith("unavailable");
});
