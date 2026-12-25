import { describe, expect, it } from "@effect/vitest";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ProviderReleaseNotes from "./ProviderReleaseNotes.ts";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";

const CODEX = ProviderDriverKind.make("codex");

const release = (tag: string, body: string | null) => ({
  tag_name: tag,
  draft: false,
  published_at: "2026-12-10T19:52:23Z",
  body,
  assets: [{ name: "codex-aarch64-apple-darwin.tar.gz" }],
});

const fakeGitHub = (routes: Readonly<Record<string, Response | (() => Response)>>) =>
  Layer.effect(ProviderReleaseNotes.ProviderReleaseNotes, ProviderReleaseNotes.make()).pipe(
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          const path = new URL(request.url).pathname.replace("/repos/", "");
          const route = routes[decodeURIComponent(path)];
          const response =
            typeof route === "function"
              ? route()
              : (route?.clone() ?? new Response(null, { status: 404 }));
          return Effect.succeed(HttpClientResponse.fromWeb(request, response));
        }),
      ),
    ),
  );

describe("releaseNoteItems", () => {
  it("keeps top-level changes as plain text and stops before contributor lists", () => {
    expect(
      ProviderReleaseNotes.releaseNoteItems(
        [
          "## New Features",
          "- **Faster** startup in [the TUI](https://example.com) <img src=x onerror=alert(1)>",
          "  - nested detail",
          "* Fixed `agy login` &amp; logout",
          "",
          "Full Changelog: https://github.com/openai/codex/compare/a...b",
          "## New Contributors",
          "- @someone made their first contribution",
        ].join("\n"),
      ),
    ).toEqual(["Faster startup in the TUI", "Fixed `agy login` & logout"]);
  });

  it("drops a changelog that repeats the highlights, but keeps one that is the only list", () => {
    expect(
      ProviderReleaseNotes.releaseNoteItems(
        ["## Bug Fixes", "- Fixed resume", "## Changelog", "- #66513 Fix resume @dev"].join("\n"),
      ),
    ).toEqual(["Fixed resume"]);
    expect(
      ProviderReleaseNotes.releaseNoteItems(
        ["## Changelog", "- #66513 Fix resume @dev"].join("\n"),
      ),
    ).toEqual(["#66513 Fix resume @dev"]);
  });

  it("falls back to paragraphs and bounds each item", () => {
    expect(ProviderReleaseNotes.releaseNoteItems("Release 0.178.0-alpha.3")).toEqual([
      "Release 0.178.0-alpha.3",
    ]);
    expect(ProviderReleaseNotes.releaseNoteItems(`- ${"x".repeat(900)}`)[0]).toHaveLength(500);
  });
});

describe("versionsInRange", () => {
  it("lists stable tags after the installed version through the offered one, newest first", () => {
    expect(
      ProviderReleaseNotes.versionsInRange({
        tagPrefix: "rust-v",
        tags: [
          "rust-v0.175.0",
          "rust-v0.177.1",
          "rust-v0.176.0",
          "rust-v0.178.0-alpha.3",
          "rust-v0.177.0-alpha.7",
          "rust-v0.177.0",
          "rust-v0.176.1",
          "rust-v0.178.0",
          "cli-rs-v0.177.0",
        ],
        installed: "0.175.0",
        offered: "0.177.1",
      }).map(({ version }) => version),
    ).toEqual(["0.177.1", "0.177.0", "0.176.1", "0.176.0"]);
  });

  it("never narrows the tag search past a version it would skip", () => {
    expect(ProviderReleaseNotes.sharedVersionPrefix("0.175.0", "0.177.1")).toBe("0.17");
    expect(ProviderReleaseNotes.sharedVersionPrefix("2.0.1", "2.0.14")).toBe("2.0.");
    expect(ProviderReleaseNotes.sharedVersionPrefix("0.18.0", "0.180.0")).toBe("0.");
    expect(ProviderReleaseNotes.sharedVersionPrefix("2.0.9", "2.1.0")).toBe("2.");
  });
});

describe("ProviderReleaseNotes", () => {
  it.effect(
    "reads every skipped release from tags, even when the list API would order it late",
    () =>
      Effect.gen(function* () {
        const notes = yield* ProviderReleaseNotes.ProviderReleaseNotes;
        const result = yield* notes.get({
          driver: CODEX,
          installedVersion: "0.175.0",
          offeredVersion: "0.177.0",
        });
        expect(result.status).toBe("partial");
        expect(result.releases.map((entry) => [entry.version, entry.items])).toEqual([
          ["0.177.0", ["Added plugins"]],
          ["0.176.1", []],
          ["0.176.0", ["Fixed resume"]],
        ]);
        expect(result.releases[1]?.url).toBe(
          "https://github.com/openai/codex/releases/tag/rust-v0.176.1",
        );
      }).pipe(
        Effect.provide(
          fakeGitHub({
            "openai/codex/git/matching-refs/tags/rust-v0.17": Response.json(
              ["rust-v0.175.0", "rust-v0.176.0", "rust-v0.176.1", "rust-v0.177.0"].map((tag) => ({
                ref: `refs/tags/${tag}`,
              })),
            ),
            "openai/codex/releases/tags/rust-v0.177.0": Response.json(
              release("rust-v0.177.0", "- Added plugins"),
            ),
            "openai/codex/releases/tags/rust-v0.176.0": Response.json(
              release("rust-v0.176.0", "- Fixed resume"),
            ),
          }),
        ),
      ),
  );

  it.effect("reports GitHub's rate limit instead of empty notes", () =>
    Effect.gen(function* () {
      const notes = yield* ProviderReleaseNotes.ProviderReleaseNotes;
      const result = yield* notes.get({
        driver: CODEX,
        installedVersion: "0.175.0",
        offeredVersion: "0.177.0",
      });
      expect(result).toMatchObject({
        status: "rate-limited",
        releases: [],
        historyUrl: "https://github.com/openai/codex/releases",
      });
    }).pipe(
      Effect.provide(
        fakeGitHub({
          "openai/codex/git/matching-refs/tags/rust-v0.17": () =>
            new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
        }),
      ),
    ),
  );

  it.effect("links to the vendor's page for a provider without readable notes", () =>
    Effect.gen(function* () {
      const notes = yield* ProviderReleaseNotes.ProviderReleaseNotes;
      expect(
        yield* notes.get({
          driver: ProviderDriverKind.make("fx"),
          installedVersion: "0.0.18",
          offeredVersion: "0.0.20",
        }),
      ).toMatchObject({ status: "unsupported", historyUrl: "https://fx.sh/changelog" });
    }).pipe(Effect.provide(fakeGitHub({}))),
  );
});
