import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { type SidebarRouteReveal, useActiveRowReveal } from "./routeReveal";

const ROW_HEIGHT_PX = 24;

function RevealList(props: {
  readonly reveal: SidebarRouteReveal;
  readonly rowKeys: ReadonlyArray<string>;
  readonly activeKey: string | null;
  readonly inPlace?: boolean;
}) {
  const revealActiveRow = useActiveRowReveal(props.reveal, props.activeKey, props.inPlace);
  return (
    <ul aria-label="Threads" style={{ height: ROW_HEIGHT_PX * 4, overflowY: "auto", margin: 0 }}>
      {props.rowKeys.map((key) => (
        <li
          key={key}
          ref={key === props.activeKey ? (row) => revealActiveRow(row, key) : undefined}
          tabIndex={-1}
          style={{ height: ROW_HEIGHT_PX }}
        >
          {key}
        </li>
      ))}
    </ul>
  );
}

const rowKeys = (count: number) => Array.from({ length: count }, (_, index) => `thread-${index}`);
const newReveal = (): SidebarRouteReveal => ({ observedKey: null, pendingKey: null });

describe("useActiveRowReveal", () => {
  it("scrolls an off-screen row into view when the route opens its thread", async () => {
    const reveal = newReveal();
    const keys = rowKeys(50);
    await using screen = await render(
      <RevealList reveal={reveal} rowKeys={keys} activeKey="thread-0" />,
      // No router: the route arrives as the activeKey prop.
      { router: false },
    );
    const target = screen.getByText("thread-40", { exact: true });
    await expect.element(target).not.toBeInViewport();

    await screen.rerender(<RevealList reveal={reveal} rowKeys={keys} activeKey="thread-40" />);

    await expect.element(target).toBeInViewport();
  });

  it("stops a margin short of the edge, so the revealed row is not cut off there", async () => {
    const reveal = newReveal();
    const keys = rowKeys(50);
    await using screen = await render(
      <RevealList reveal={reveal} rowKeys={keys} activeKey="thread-0" />,
      { router: false },
    );
    const list = screen.getByRole("list", { name: "Threads" }).element();

    await screen.rerender(<RevealList reveal={reveal} rowKeys={keys} activeKey="thread-40" />);

    // Four rows show. The margin is capped at half the room left, so the row sits mid-list.
    await vi.waitFor(() => expect(list.scrollTop).toBe(ROW_HEIGHT_PX * 38.5));
  });

  it("leaves the list where it is for a row that already shows in part", async () => {
    const reveal = newReveal();
    const keys = rowKeys(50);
    await using screen = await render(
      <RevealList reveal={reveal} rowKeys={keys} activeKey="thread-0" />,
      { router: false },
    );
    const list = screen.getByRole("list", { name: "Threads" }).element();
    // The fifth row is half under the bottom edge.
    list.scrollTop = ROW_HEIGHT_PX / 2;

    await screen.rerender(<RevealList reveal={reveal} rowKeys={keys} activeKey="thread-4" />);

    await vi.waitFor(() => expect(reveal.pendingKey).toBeNull());
    expect(list.scrollTop).toBe(ROW_HEIGHT_PX / 2);
  });

  it("leaves the list at its top for the thread the app loads on", async () => {
    const reveal = newReveal();
    await using screen = await render(
      <RevealList reveal={reveal} rowKeys={rowKeys(50)} activeKey="thread-40" />,
      { router: false },
    );
    const list = screen.getByRole("list", { name: "Threads" }).element();

    await vi.waitFor(() => expect(reveal.pendingKey).toBeNull());
    expect(list.scrollTop).toBe(0);
  });

  it("leaves the list where it is when the user clicked the row that opened the thread", async () => {
    const reveal = newReveal();
    const keys = rowKeys(50);
    await using screen = await render(
      <RevealList reveal={reveal} rowKeys={keys} activeKey="thread-0" />,
      // No router: the route arrives as the activeKey prop.
      { router: false },
    );
    const row = screen.getByText("thread-2", { exact: true });
    await userEvent.hover(row);
    // Even a measure forces a layout of the thread being opened.
    using measure = vi.spyOn(Element.prototype, "getBoundingClientRect");

    await screen.rerender(<RevealList reveal={reveal} rowKeys={keys} activeKey="thread-2" />);

    await vi.waitFor(() => expect(reveal.pendingKey).toBeNull());
    expect(measure.mock.contexts).not.toContain(row.element());
  });

  it("reveals the active row when it mounts after the shells arrive", async () => {
    // The app has been on another thread, so this route is a move the user made.
    const reveal: SidebarRouteReveal = { observedKey: "thread-0", pendingKey: null };
    // The route already names the thread, but its environment's shells have not
    // listed it yet.
    await using screen = await render(
      <RevealList reveal={reveal} rowKeys={rowKeys(5)} activeKey="thread-40" />,
      // No router: the route arrives as the activeKey prop.
      { router: false },
    );
    await expect.element(screen.getByText("thread-4", { exact: true })).toBeInTheDocument();

    await screen.rerender(
      <RevealList reveal={reveal} rowKeys={rowKeys(50)} activeKey="thread-40" />,
    );

    await expect.element(screen.getByText("thread-40", { exact: true })).toBeInViewport();
  });

  it("reveals a distant row nested inside a content-visibility:auto item, including after a hidden sheet opens", async () => {
    function SkippedContentList(props: {
      readonly reveal: SidebarRouteReveal;
      readonly rowKeys: ReadonlyArray<string>;
      readonly activeKey: string | null;
      readonly initiallyHidden?: boolean;
    }) {
      const revealActiveRow = useActiveRowReveal(props.reveal, props.activeKey);
      return (
        <div
          data-testid="sheet-wrapper"
          style={props.initiallyHidden ? { display: "none" } : undefined}
        >
          <ul
            aria-label="Threads"
            style={{ height: ROW_HEIGHT_PX * 4, overflowY: "auto", margin: 0, padding: 0 }}
          >
            {props.rowKeys.map((key) => (
              <li
                key={key}
                data-thread-item={key}
                style={{
                  listStyle: "none",
                  contentVisibility: "auto",
                  containIntrinsicSize: `auto ${ROW_HEIGHT_PX}px`,
                }}
              >
                <div
                  ref={key === props.activeKey ? (row) => revealActiveRow(row, key) : undefined}
                  style={{ height: ROW_HEIGHT_PX }}
                >
                  {key}
                </div>
              </li>
            ))}
          </ul>
        </div>
      );
    }

    const errors: string[] = [];
    const onError = (event: ErrorEvent) => errors.push(event.message);
    window.addEventListener("error", onError);
    try {
      const keys = rowKeys(200);
      const reveal = newReveal();
      {
        await using screen = await render(
          <SkippedContentList reveal={reveal} rowKeys={keys} activeKey="thread-0" />,
          { router: false },
        );

        await screen.rerender(
          <SkippedContentList reveal={reveal} rowKeys={keys} activeKey="thread-180" />,
        );
        await expect.element(screen.getByText("thread-180", { exact: true })).toBeInViewport();
        expect(reveal.pendingKey).toBeNull();
      }

      // Mount a fresh list at scrollTop=0 so the distant row stays skipped by content-visibility:auto
      // when the kept-mounted narrow sheet opens without re-rendering rows.
      const sheetReveal: SidebarRouteReveal = { observedKey: "thread-0", pendingKey: null };
      using getClientRects = vi.spyOn(Element.prototype, "getClientRects");
      await using sheetScreen = await render(
        <SkippedContentList
          reveal={sheetReveal}
          rowKeys={keys}
          activeKey="thread-190"
          initiallyHidden
        />,
        { router: false },
      );
      await vi.waitFor(() => expect(getClientRects).toHaveBeenCalled());
      expect(sheetReveal.pendingKey).toBe("thread-190");

      const wrapper = sheetScreen.getByTestId("sheet-wrapper").element() as HTMLElement;
      wrapper.style.display = "";
      await expect.element(sheetScreen.getByText("thread-190", { exact: true })).toBeInViewport();
      expect(sheetReveal.pendingKey).toBeNull();
      expect(errors).toEqual([]);
    } finally {
      window.removeEventListener("error", onError);
    }
  });
});
