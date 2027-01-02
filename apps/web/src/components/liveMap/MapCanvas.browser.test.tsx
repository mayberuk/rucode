import "~/index.css";

import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { LiveMap, MapColumn, MapNode } from "@t3tools/client-runtime/state/live-map";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useLayoutEffect } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { MapCanvas } from "./MapCanvas";
import { MAP_TARGET, useMapAnchor, type MapCard, type MapCardProps } from "./mapCard";
import { mapView } from "./mapView";

interface Spec {
  readonly id: string;
  /** A column for a top-level node, otherwise the id of its parent. */
  readonly at: string;
  readonly needsYou?: boolean;
}

const COLUMNS: ReadonlyArray<string> = ["talk", "chief", "coordinators"];

/** Every object is new on each call, so only the view's own comparisons can spare a card. */
function liveMap(specs: ReadonlyArray<Spec>, links: ReadonlyArray<[string, string]>): LiveMap {
  const nodes = new Map<string, MapNode>();
  const children = new Map<string, string[]>();
  for (const [order, spec] of specs.entries()) {
    const parent = COLUMNS.includes(spec.at) ? null : spec.at;
    nodes.set(spec.id, {
      id: spec.id,
      kind: parent === null ? "crate" : "marble",
      column: parent === null ? (spec.at as MapColumn) : nodes.get(parent)!.column,
      parent,
      needsYou: spec.needsYou ?? false,
      words: spec.id,
      order,
    });
    children.set(spec.at, [...(children.get(spec.at) ?? []), spec.id]);
  }
  return {
    nodes,
    children,
    links: links.map(([from, to]) => ({ id: `${from}>${to}`, kind: "string", from, to })),
  };
}

const SPECS: ReadonlyArray<Spec> = [
  { id: "t1", at: "talk" },
  { id: "m1", at: "t1" },
  { id: "t2", at: "talk" },
  { id: "c1", at: "chief" },
  { id: "k1", at: "coordinators" },
  { id: "d1", at: "k1" },
  { id: "d2", at: "k1" },
];
const LINKS: ReadonlyArray<[string, string]> = [
  ["c1", "t1"],
  ["c1", "k1"],
  ["t2", "d2"],
];
const TITLES = { talk: "Shelf", chief: "Middle", coordinators: "Boxes" };

/** Two made-up kinds. A crate has one row per line leaving it that names a link. */
function madeUpKinds(input: {
  readonly renders: string[];
  readonly grown: (id: string) => Atom.Atom<boolean>;
  readonly rows: Record<string, ReadonlyArray<string>>;
}): Record<string, MapCard> {
  function Card({ id, node, nested, children }: MapCardProps) {
    useLayoutEffect(() => {
      input.renders.push(id);
    });
    const anchor = useMapAnchor();
    const tall = useAtomValue(input.grown(id));
    return (
      <div className={nested ? "ps-7" : undefined}>
        <button
          type="button"
          {...MAP_TARGET}
          {...anchor("in", id)}
          className="block min-h-11 w-full px-3 text-start text-sm"
        >
          {node.words}
          {node.needsYou ? " needs you" : ""}
        </button>
        {(input.rows[id] ?? []).map((link) => (
          <div key={link} {...anchor("out", link)} className="h-8 text-xs">
            follows
          </div>
        ))}
        {tall ? <div className="h-10">one line more</div> : null}
        {children}
      </div>
    );
  }
  return { crate: { Card }, marble: { Card } };
}

async function mount(specs = SPECS, links = LINKS, size: readonly [number, number] = [1280, 800]) {
  await page.viewport(...size);
  const renders: string[] = [];
  const registry = AtomRegistry.make();
  const mapAtom = Atom.make(liveMap(specs, links));
  const grown = Atom.family((_id: string) => Atom.make(false));
  const cards = madeUpKinds({ renders, grown, rows: { c1: ["c1>t1", "c1>k1"] } });
  const unfoldAll = Atom.make(false);
  const view = mapView(mapAtom, unfoldAll);
  const container = document.createElement("div");
  container.style.cssText = `display:flex;flex-direction:column;width:${size[0]}px;height:${size[1]}px`;
  const screen = await render(
    <RegistryContext.Provider value={registry}>
      <MapCanvas view={view} cards={cards} titles={TITLES} footer={<span>footer words</span>} />
    </RegistryContext.Provider>,
    { container },
  );
  const find = <E extends Element = HTMLElement>(selector: string) => {
    const element = container.querySelector<E>(selector);
    if (!element) throw new Error(`Nothing matches ${selector}`);
    return element;
  };
  const lineIds = () =>
    Array.from(container.querySelectorAll("[data-map-line-id]"), (line) =>
      line.getAttribute("data-map-line-id"),
    ).sort();
  return {
    screen,
    container,
    renders,
    find,
    lineIds,
    card: (id: string) => find(`[data-map-node="${id}"]`),
    target: (id: string) => find(`[data-map-anchor="in:${id}"]`),
    line: (id: string) => find(`[data-map-line-id="${id}"]`),
    /** Where the drawn line starts and stops, in the page's pixels. */
    ends(id: string) {
      const path = find<SVGPathElement>(`[data-map-line-id="${id}"] path`);
      const at = (length: number) =>
        path.getPointAtLength(length).matrixTransform(path.getScreenCTM()!);
      return { start: at(0), end: at(path.getTotalLength()) };
    },
    set: (next: ReadonlyArray<Spec>, nextLinks = links) =>
      act(() => registry.set(mapAtom, liveMap(next, nextLinks))),
    unfold: (all: boolean) => act(() => registry.set(unfoldAll, all)),
    grow: (id: string) => act(() => registry.set(grown(id) as Atom.Writable<boolean>, true)),
    [Symbol.asyncDispose]: async () => {
      await screen[Symbol.asyncDispose]();
      registry.dispose();
    },
  };
}

const middle = (element: Element) => {
  const box = element.getBoundingClientRect();
  return box.top + box.height / 2;
};
const edge = (element: Element, side: "left" | "right") => element.getBoundingClientRect()[side];

describe("MapCanvas", () => {
  it("draws kinds it has never heard of, nested and joined at their anchors", async () => {
    await using map = await mount();
    await vi.waitFor(() => expect(map.lineIds()).toEqual(["c1>k1", "c1>t1", "t2>d2"]));

    expect(map.card("t1").contains(map.card("m1"))).toBe(true);
    expect(map.card("k1").contains(map.card("d2"))).toBe(true);
    await expect.element(map.screen.getByRole("region", { name: "Boxes" })).toBeVisible();

    // Everything leaves the middle card from the middle of its lower edge.
    const top = map.card("c1").getBoundingClientRect();
    for (const [id, target, side] of [
      ["c1>t1", "t1", "right"],
      ["c1>k1", "k1", "left"],
    ] as const) {
      const { start, end } = map.ends(id);
      expect(start.x).toBeCloseTo((top.left + top.right) / 2, 0);
      expect(start.y).toBeCloseTo(top.bottom, 0);
      expect(end.x).toBeCloseTo(edge(map.card(target), side), 0);
      expect(end.y).toBeCloseTo(middle(map.target(target)), 0);
    }

    // No anchor at the start: level with its own row. A nested end: the edge of the card around it.
    const toNested = map.ends("t2>d2");
    expect(toNested.start.x).toBeCloseTo(edge(map.card("t2"), "right"), 0);
    expect(toNested.start.y).toBeCloseTo(middle(map.card("t2")), 0);
    expect(toNested.end.x).toBeCloseTo(edge(map.card("k1"), "left"), 0);
    expect(toNested.end.y).toBeCloseTo(middle(map.target("d2")), 0);
  });

  it("draws every line's outline before the lines of its group", async () => {
    await using map = await mount();
    await vi.waitFor(() => expect(map.lineIds()).toHaveLength(LINKS.length));

    const lines = Array.from(map.container.querySelectorAll("[data-map-line-id]"));
    for (const line of lines) {
      const id = line.getAttribute("data-map-line-id");
      const outline = map.find(`[data-map-outline-id="${id}"]`);
      const inner = line.parentElement!;
      expect(outline.parentElement).toBe(inner.parentElement);
      expect(outline.getAttribute("d")).toBe(line.querySelector("path")!.getAttribute("d"));
      const group = Array.from(outline.parentElement!.children);
      expect(group.indexOf(outline)).toBeLessThan(group.indexOf(inner));
    }
  });

  it("draws no line across a card that is not one of its ends", async () => {
    await using map = await mount();
    await vi.waitFor(() => expect(map.lineIds()).toHaveLength(LINKS.length));

    const frames = Array.from(map.container.querySelectorAll("[data-map-frame]"));
    const crossed = LINKS.flatMap(([from, to]) => {
      const path = map.find<SVGPathElement>(`[data-map-line-id="${from}>${to}"] path`);
      const others = frames.filter(
        (frame) => !frame.contains(map.card(from)) && !frame.contains(map.card(to)),
      );
      const length = path.getTotalLength();
      const points = Array.from({ length: 201 }, (_, step) =>
        path.getPointAtLength((length * step) / 200).matrixTransform(path.getScreenCTM()!),
      );
      return others
        .filter((frame) => {
          const box = frame.getBoundingClientRect();
          return points.some(
            ({ x, y }) => x > box.left && x < box.right && y > box.top && y < box.bottom,
          );
        })
        .map((frame) => `${from}>${to} crosses ${frame.getAttribute("data-map-frame")}`);
    });
    expect(crossed).toEqual([]);
  });

  it("redraws only the card that started to need the person", async () => {
    await using map = await mount();
    await vi.waitFor(() => expect(map.lineIds()).toHaveLength(3));
    map.renders.length = 0;
    const changed: Node[] = [];
    const observer = new MutationObserver((records) => {
      changed.push(...records.map((record) => record.target));
    });
    observer.observe(map.container, {
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    });

    await map.set(SPECS.map((spec) => (spec.id === "d1" ? { ...spec, needsYou: true } : spec)));
    await expect.element(map.screen.getByText("d1 needs you")).toBeVisible();

    expect(map.renders).toEqual(["d1"]);
    changed.push(...observer.takeRecords().map((record) => record.target));
    observer.disconnect();
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.filter((node) => !map.card("d1").contains(node))).toEqual([]);
  });

  it("dims what a pointed card is not linked to without drawing a card again", async () => {
    await using map = await mount();
    await vi.waitFor(() => expect(map.lineIds()).toHaveLength(3));
    map.renders.length = 0;

    await userEvent.hover(map.target("t2"));
    await expect.element(map.card("t2")).toHaveAttribute("data-lit");
    // t2 is linked to a node inside k1 and to nothing else.
    expect(map.card("k1").hasAttribute("data-lit")).toBe(true);
    expect(map.card("t1").hasAttribute("data-lit")).toBe(false);
    expect(map.card("c1").hasAttribute("data-lit")).toBe(false);
    await vi.waitFor(() => {
      expect(getComputedStyle(map.card("t1")).opacity).toBe("0.5");
      expect(getComputedStyle(map.card("k1")).opacity).toBe("1");
      expect(getComputedStyle(map.line("c1>t1")).opacity).toBe("0.3");
      expect(getComputedStyle(map.line("t2>d2")).opacity).toBe("1");
    });

    await userEvent.hover(map.screen.getByText("footer words"));
    await vi.waitFor(() => expect(getComputedStyle(map.card("t1")).opacity).toBe("1"));
    expect(map.renders).toEqual([]);
  });

  it("moves the line ends below a card that grows by a line", async () => {
    await using map = await mount();
    await vi.waitFor(() => expect(map.lineIds()).toHaveLength(3));
    const before = map.ends("t2>d2").start.y;
    const anchorBefore = middle(map.card("t2"));

    await map.grow("t1");

    await vi.waitFor(() => expect(map.ends("t2>d2").start.y).toBeGreaterThan(before + 1));
    expect(middle(map.card("t2"))).toBeGreaterThan(anchorBefore + 1);
    expect(map.ends("t2>d2").start.y).toBeCloseTo(middle(map.card("t2")), 0);
  });

  it("never folds away a node that needs the person, and ends a line at the fold", async () => {
    const drivers = Array.from({ length: 15 }, (_, at): Spec => ({ id: `d${at + 1}`, at: "k1" }));
    const specs: Spec[] = [
      ...Array.from({ length: 26 }, (_, at): Spec => ({ id: `t${at + 1}`, at: "talk" })),
      { id: "k1", at: "coordinators" },
      ...drivers.map((spec) => (spec.id === "d13" ? { ...spec, needsYou: true } : spec)),
      { id: "deep", at: "d15", needsYou: true },
    ];
    await using map = await mount(
      specs.map((spec) => (spec.id === "t26" ? { ...spec, needsYou: true } : spec)),
      [["t1", "d14"]],
    );
    const drawn = (id: string) => map.container.querySelector(`[data-map-node="${id}"]`) !== null;
    const fold = (key: string) => map.find(`[data-map-fold="${key}"]`);

    await vi.waitFor(() => expect(map.lineIds()).toEqual(["t1>d14"]));
    expect(["d12", "d13", "d14", "d15", "deep"].filter(drawn)).toEqual([
      "d12",
      "d13",
      "d15",
      "deep",
    ]);
    expect(["t24", "t25", "t26"].filter(drawn)).toEqual(["t24", "t26"]);
    expect(fold("k1").textContent).toBe("1 more");
    expect(fold("talk").textContent).toBe("1 more");
    expect(map.ends("t1>d14").end.y).toBeCloseTo(middle(fold("k1")), 0);

    await userEvent.click(fold("k1").querySelector("button")!);
    await vi.waitFor(() => expect(drawn("d14")).toBe(true));
    await vi.waitFor(() =>
      expect(map.ends("t1>d14").end.y).toBeCloseTo(middle(map.target("d14")), 0),
    );
    await userEvent.click(map.screen.getByRole("button", { name: "Show fewer" }));
    await vi.waitFor(() => expect(drawn("d14")).toBe(false));

    // Search and the filter open every fold, with nothing to close by hand.
    await map.unfold(true);
    expect(["t25", "d14"].filter(drawn)).toEqual(["t25", "d14"]);
    expect(map.container.querySelector("[data-map-fold]")).toBeNull();
  });

  it("is one tab stop whose arrows reach every card, and zooms from the keyboard", async () => {
    await using map = await mount(SPECS, LINKS, [900, 800]);
    await vi.waitFor(() => expect(map.lineIds()).toHaveLength(3));
    const targets = () => Array.from(map.container.querySelectorAll("[data-map-target]"));
    const ids = SPECS.map((spec) => spec.id);
    expect(targets().filter((element) => element.getAttribute("tabindex") === "0")).toEqual([
      map.target("t1"),
    ]);

    // Follow all four arrows out of every card reached so far.
    const reached = [map.target("t1")];
    for (const from of reached) {
      for (const key of ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]) {
        from.focus();
        await userEvent.keyboard(`{${key}}`);
        const to = document.activeElement as HTMLElement;
        if (!reached.includes(to)) reached.push(to);
      }
    }
    expect(reached.map((element) => element.textContent).sort()).toEqual([...ids].sort());
    expect(targets().filter((element) => element.getAttribute("tabindex") === "0")).toHaveLength(1);

    await userEvent.keyboard("{End}");
    expect(document.activeElement).toBe(map.target("d2"));
    await userEvent.keyboard("{Home}");
    expect(document.activeElement).toBe(map.target("t1"));

    // Opened fitted to the width, in a window too narrow for the map to reach its largest fit.
    const scene = map.find('[data-map-node="t1"]').closest(".origin-top-left")!;
    const width = () => scene.getBoundingClientRect().width;
    const scroll = scene.parentElement!.parentElement!.parentElement!;
    const fitted = scroll.clientWidth - 48;
    expect(width()).toBeCloseTo(fitted, 0);
    await userEvent.keyboard("+");
    expect(width()).toBeGreaterThan(fitted + 1);
    await userEvent.keyboard("0");
    expect(width()).toBeCloseTo(fitted, 0);
    await userEvent.keyboard("-");
    expect(width()).toBeLessThan(fitted - 1);
  });

  it("is one list without lines or zoom under 640 px", async () => {
    await using map = await mount(SPECS, LINKS, [390, 844]);
    await expect.element(map.screen.getByText("d2")).toBeVisible();

    expect(
      Array.from(map.container.querySelectorAll("section h2"), (title) => title.textContent),
    ).toEqual(["Middle", "Shelf", "Boxes"]);
    expect(map.lineIds()).toEqual([]);
    await expect
      .element(map.screen.getByRole("button", { name: "Zoom in" }))
      .not.toBeInTheDocument();
    const list = map.find('[data-map-node="t1"]').closest("section")!.parentElement!.parentElement!;
    expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
  });
});
