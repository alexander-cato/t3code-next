import { expect, it, vi } from "vite-plus/test";

// Each browser test file runs with storage of its own (test/isolatedWebStorage.ts).
it("keeps this file's storage away from every other document on the origin", async () => {
  using stack = new DisposableStack();
  localStorage.setItem("isolation-probe", "this file");
  sessionStorage.setItem("isolation-probe", "this file");
  stack.defer(() => {
    localStorage.removeItem("isolation-probe");
    sessionStorage.removeItem("isolation-probe");
  });
  const frame = document.createElement("iframe");
  document.body.append(frame);
  stack.defer(() => frame.remove());
  const other = frame.contentWindow!;
  expect(other.localStorage.getItem("isolation-probe")).toBeNull();
  expect(other.sessionStorage.getItem("isolation-probe")).toBeNull();
  other.localStorage.setItem("isolation-probe-other", "another file");
  stack.defer(() => other.localStorage.removeItem("isolation-probe-other"));
  expect(localStorage.getItem("isolation-probe-other")).toBeNull();
});

it("behaves as Storage, including for tests that spy on its prototype", () => {
  using stack = new DisposableStack();
  stack.defer(() => localStorage.clear());
  localStorage.setItem("a", "1");
  localStorage.setItem("b", "2");
  expect(localStorage).toBeInstanceOf(Storage);
  expect(localStorage.length).toBe(2);
  expect([localStorage.key(0), localStorage.key(1)]).toEqual(["a", "b"]);
  localStorage.removeItem("a");
  expect(localStorage.getItem("a")).toBeNull();
  using _full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
  });
  expect(() => localStorage.setItem("c", "3")).toThrow("The quota has been exceeded.");
});
