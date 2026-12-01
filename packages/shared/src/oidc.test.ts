import { expect, it, vi } from "vite-plus/test";

import { discoverOidc, oidcDiscoveryUrl } from "./oidc.ts";

const issuer = "https://accounts.example.test/realms/connect";
const metadata = {
  issuer,
  authorization_endpoint: `${issuer}/authorize`,
  token_endpoint: `${issuer}/token`,
  jwks_uri: `${issuer}/keys`,
};

it.each([
  ["https://accounts.example.test", "https://accounts.example.test"],
  ["https://accounts.example.test/", "https://accounts.example.test"],
  [`${issuer}//`, issuer],
  [
    "https://accounts.example.test/東京//connect%2F/",
    "https://accounts.example.test/東京//connect%2F",
  ],
  ["http://[::1]:34338/issuer///", "http://[::1]:34338/issuer"],
])("builds the discovery URL for %s", (input, base) => {
  expect(oidcDiscoveryUrl(input)).toBe(`${base}/.well-known/openid-configuration`);
});

it("aborts the response body at the discovery deadline measured from the start of the request", async () => {
  vi.useFakeTimers();
  try {
    const headers = Promise.withResolvers<Response>();
    const bodyStarted = Promise.withResolvers<void>();
    const response = Response.json(metadata);
    const request = vi.fn<typeof fetch>().mockReturnValue(headers.promise);
    const discovery = discoverOidc(issuer, request);
    const options = request.mock.calls[0]?.[1];
    const signal = options?.signal;
    expect(options?.redirect).toBe("error");
    expect(signal).toBeInstanceOf(AbortSignal);

    const abort = new DOMException("The request was aborted", "AbortError");
    using body = vi.spyOn(response, "json").mockImplementation(
      () =>
        new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(abort), { once: true });
          bodyStarted.resolve();
        }),
    );
    await vi.advanceTimersByTimeAsync(4_000);
    headers.resolve(response);
    await bodyStarted.promise;
    expect(body).toHaveBeenCalledOnce();

    const failure = expect(discovery).rejects.toBe(abort);
    await vi.advanceTimersByTimeAsync(5_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await failure;
    expect(signal?.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it.each([true, false])("clears the discovery deadline after a settled request (%s)", async (ok) => {
  vi.useFakeTimers();
  try {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(ok ? Response.json(metadata) : new Response(null, { status: 503 }));
    const discovery = discoverOidc(issuer, request);
    if (ok) {
      await expect(discovery).resolves.toMatchObject({ tokenEndpoint: metadata.token_endpoint });
    } else {
      await expect(discovery).rejects.toThrow("Could not load OIDC discovery metadata.");
    }
    expect(vi.getTimerCount()).toBe(0);
    expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
