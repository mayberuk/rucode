import "~/index.css";

import { type ComponentProps, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render, type Screen } from "../../../../test/render";
import { DockedShelves, type DockedShelvesProps } from "./DockedShelves";

const rows = (name: string, count: number) =>
  Array.from({ length: count }, (_, index) => (
    <li key={`${name}-${index}`} className="h-10">
      {name} {index + 1}
    </li>
  ));

const settled = (
  overrides: Partial<DockedShelvesProps["settled"]> = {},
): DockedShelvesProps["settled"] => ({
  count: 30,
  today: rows("done", 10),
  putAwayToday: rows("away", 10),
  earlier: rows("old", 10),
  hiddenCount: 0,
  loading: false,
  failed: false,
  onShowMore: () => {},
  ...overrides,
});

type HarnessProps = Partial<Omit<DockedShelvesProps, "container">> & { height?: number };

function Harness({ height = 900, ...props }: HarnessProps) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const style: ComponentProps<"div">["style"] = {
    height,
    display: "flex",
    flexDirection: "column",
  };
  return (
    <div ref={setContainer} style={style}>
      <div style={{ flex: 1, minHeight: 0 }} />
      <DockedShelves
        container={container}
        onInlineChange={() => {}}
        inProgress={{ count: 12, children: rows("busy", 12) }}
        snoozed={{ count: 2, children: rows("later", 2) }}
        settled={settled()}
        {...props}
      />
    </div>
  );
}

const headings = (screen: Screen) =>
  Array.from(screen.container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]"));
const heading = (screen: Screen, label: string) =>
  headings(screen).find((button) => button.textContent?.startsWith(label))!;
const open = (screen: Screen, label: string) => userEvent.click(heading(screen, label));
const lists = (screen: Screen) => Array.from(screen.container.querySelectorAll("ul"));

/** Opened shelves persist, so each test starts and leaves with none. */
function cleanStorage() {
  localStorage.clear();
  return { [Symbol.dispose]: () => localStorage.clear() };
}

/** `answered` is the shelves' first answer about where they belong; `next` waits for a later one. */
function placement() {
  let answer: (inline: boolean) => void = () => {};
  const next = () =>
    new Promise<boolean>((resolve) => {
      answer = resolve;
    });
  return { answered: next(), next, onInlineChange: (inline: boolean) => answer(inline) };
}

describe("DockedShelves", () => {
  it("names each open list and points its heading at it", async () => {
    using _storage = cleanStorage();
    await using screen = await render(<Harness />);
    const controlled = (label: string) => heading(screen, label).getAttribute("aria-controls");
    expect(headings(screen).map((button) => button.getAttribute("aria-controls"))).toEqual([
      null,
      null,
      null,
    ]);

    await open(screen, "Snoozed");
    await open(screen, "Settled");
    for (const label of ["Snoozed", "Settled"]) {
      const list = lists(screen).find((element) => element.id === controlled(label));
      expect(list?.getAttribute("aria-label")).toBe(label);
    }
    expect(controlled("Snoozed")).not.toBe(controlled("Settled"));
    expect(controlled("In progress")).toBeNull();
  });

  it("starts closed with counts, and toggles one shelf alone", async () => {
    using _storage = cleanStorage();
    await using screen = await render(<Harness />);
    expect(headings(screen).map((button) => button.textContent)).toEqual([
      "In progress12",
      "Snoozed2",
      "Settled30",
    ]);
    expect(headings(screen).map((button) => button.getAttribute("aria-expanded"))).toEqual([
      "false",
      "false",
      "false",
    ]);
    expect(headings(screen).map((button) => button.getBoundingClientRect().height)).toEqual([
      32, 32, 32,
    ]);
    expect(lists(screen)).toHaveLength(0);

    await open(screen, "Snoozed");
    expect(headings(screen).map((button) => button.getAttribute("aria-expanded"))).toEqual([
      "false",
      "true",
      "false",
    ]);
    expect(lists(screen)).toHaveLength(1);
    expect(lists(screen)[0]!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      heading(screen, "Snoozed").getBoundingClientRect().top,
    );

    await screen.unmount();
    await using again = await render(<Harness />);
    expect(heading(again, "Snoozed").getAttribute("aria-expanded")).toBe("true");
    await open(again, "Snoozed");
    expect(lists(again)).toHaveLength(0);
  });

  const nothingSettled = settled({ count: 0, today: [], putAwayToday: [], earlier: [] });

  it.each([
    {
      empty: "In progress",
      props: { inProgress: { count: 0, children: null } },
      drawn: ["Snoozed2", "Settled30"],
    },
    {
      empty: "Snoozed",
      props: { snoozed: { count: 0, children: null } },
      drawn: ["In progress12", "Settled30"],
    },
    { empty: "Settled", props: { settled: nothingSettled }, drawn: ["In progress12", "Snoozed2"] },
  ])("draws no heading for an empty $empty shelf", async ({ props, drawn }) => {
    using _storage = cleanStorage();
    await using screen = await render(<Harness {...props} />);
    expect(headings(screen).map((button) => button.textContent)).toEqual(drawn);
  });

  it("keeps open shelves within half of 900 px and scrolls inside", async () => {
    using _storage = cleanStorage();
    const { answered, onInlineChange } = placement();
    await using screen = await render(<Harness onInlineChange={onInlineChange} />);
    expect(await answered).toBe(false);
    await open(screen, "In progress");
    await open(screen, "Snoozed");
    await open(screen, "Settled");

    const shelves = heading(screen, "Settled").parentElement!;
    expect(shelves.getBoundingClientRect().height).toBe(450);
    const [busy, later, done] = lists(screen);
    expect(busy!.scrollHeight).toBeGreaterThan(busy!.clientHeight);
    const lastBusy = busy!.lastElementChild!;
    const bottom = () => busy!.getBoundingClientRect().bottom;
    expect(lastBusy.getBoundingClientRect().top).toBeGreaterThanOrEqual(bottom());
    await userEvent.wheel(busy!, { delta: { y: busy!.scrollHeight } });
    await expect
      .poll(() => lastBusy.getBoundingClientRect().bottom)
      .toBeLessThanOrEqual(bottom() + 1);
    expect(done!.scrollHeight).toBeGreaterThan(done!.clientHeight);
    // A short list is not squeezed by the long ones beside it.
    expect(later!.clientHeight).toBe(later!.scrollHeight);
  });

  it("asks to move into the main scroll area at 360 px", async () => {
    using _storage = cleanStorage();
    const { answered, onInlineChange } = placement();
    await using _screen = await render(<Harness height={360} onInlineChange={onInlineChange} />);
    expect(await answered).toBe(true);
  });

  it("asks again as the same container is shortened and restored", async () => {
    using _storage = cleanStorage();
    const { answered, next, onInlineChange } = placement();
    await using screen = await render(<Harness onInlineChange={onInlineChange} />);
    expect(await answered).toBe(false);

    const shortened = next();
    await screen.rerender(<Harness height={360} onInlineChange={onInlineChange} />);
    expect(await shortened).toBe(true);

    const restored = next();
    await screen.rerender(<Harness height={900} onInlineChange={onInlineChange} />);
    expect(await restored).toBe(false);
  });

  // Half of 330 px holds a 78 px tile with two 32 px headings, but not with three.
  it.each([
    { snoozed: 0, inline: false },
    { snoozed: 2, inline: true },
  ])("counts only the headings drawn at 330 px ($snoozed snoozed)", async ({ snoozed, inline }) => {
    using _storage = cleanStorage();
    const { answered, onInlineChange } = placement();
    await using _screen = await render(
      <Harness
        height={330}
        snoozed={{ count: snoozed, children: null }}
        onInlineChange={onInlineChange}
      />,
    );
    expect(await answered).toBe(inline);
  });

  it.each([
    { today: 1, away: 1, earlier: 1, labels: ["Today", "Put away today", "Earlier"] },
    { today: 1, away: 0, earlier: 1, labels: ["Today", "Earlier"] },
    { today: 0, away: 1, earlier: 0, labels: ["Put away today"] },
  ])("labels only the groups with rows: $labels", async ({ today, away, earlier, labels }) => {
    using _storage = cleanStorage();
    await using screen = await render(
      <Harness
        settled={settled({
          today: rows("done", today),
          putAwayToday: rows("away", away),
          earlier: rows("old", earlier),
        })}
      />,
    );
    await open(screen, "Settled");
    const drawn = Array.from(lists(screen)[0]!.querySelectorAll("[data-settled-label]"));
    expect(drawn.map((label) => label.textContent)).toEqual(labels);
  });

  it("offers older rows, says when they load or fail, and retries", async () => {
    using _storage = cleanStorage();
    const onShowMore = vi.fn();
    const older = (state: Partial<DockedShelvesProps["settled"]>) => (
      <Harness settled={settled({ hiddenCount: 40, onShowMore, ...state })} />
    );
    await using screen = await render(older({}));
    await open(screen, "Settled");
    const more = () => lists(screen)[0]!.querySelector<HTMLButtonElement>("button")!;
    expect(more().textContent).toBe("Show 25 more");

    await screen.rerender(older({ hiddenCount: 3 }));
    expect(more().textContent).toBe("Show 3 more");

    await screen.rerender(older({ loading: true }));
    expect(more().textContent).toBe("Loading");
    expect(more().getAttribute("aria-disabled")).toBe("true");
    more().click();
    expect(onShowMore).not.toHaveBeenCalled();

    await screen.rerender(older({ loading: true, failed: true }));
    expect(more().textContent).toBe("Loading");

    await screen.rerender(older({ failed: true }));
    expect(more().textContent).toBe("Could not load older threads. Retry");
    await userEvent.click(more());
    expect(onShowMore).toHaveBeenCalledTimes(1);

    await screen.rerender(older({ hiddenCount: 15, earlier: rows("loaded", 2) }));
    expect(more().textContent).toBe("Show 15 more");
    for (const name of ["loaded 1", "loaded 2"]) {
      expect(screen.getByText(name).elements()).toHaveLength(1);
    }

    await screen.rerender(older({ hiddenCount: 0, earlier: rows("loaded", 2) }));
    expect(more()).toBeNull();
    expect(screen.getByText("loaded 2").elements()).toHaveLength(1);
  });
});
