import { describe, expect, it } from "vite-plus/test";

import { buildMap, type MapSource, reuseMap, visibleMap } from "./model.ts";
import { driverHeardAt } from "./silence.ts";

interface Shelf {
  readonly id: string;
  readonly label: string;
  readonly order: number;
  readonly waiting?: boolean;
}

interface Jar extends Shelf {
  readonly inside: string | null;
}

interface Pantry {
  readonly shelves: ReadonlyArray<Shelf>;
  readonly jars: ReadonlyArray<Jar>;
  readonly refills: ReadonlyArray<{ readonly from: string; readonly to: string }>;
}

const node = ({ id, label, order, waiting = false }: Shelf) => ({
  id,
  column: "chief" as const,
  needsYou: waiting,
  words: label,
  order,
});

const sources: Record<string, MapSource<Pantry>> = {
  shelf: (pantry) => ({
    nodes: pantry.shelves.map((shelf) => ({ ...node(shelf), parent: null })),
  }),
  jar: (pantry) => ({
    nodes: pantry.jars.map((jar) => ({ ...node(jar), column: "talk", parent: jar.inside })),
    links: pantry.refills,
  }),
};

const top: Shelf = { id: "shelf:home:top", label: "Top shelf", order: 1 };
const low: Shelf = { id: "shelf:home:low", label: "Low shelf", order: 2 };
const jam: Jar = { id: "jar:home:jam", label: "Plum jam", order: 2, inside: top.id };
const rice: Jar = { id: "jar:home:rice", label: "Brown rice", order: 1, inside: top.id };
const oats: Jar = { id: "jar:home:oats", label: "Rolled oats", order: 1, inside: low.id };

const pantry: Pantry = {
  shelves: [low, top],
  jars: [jam, rice, oats],
  refills: [
    { from: jam.id, to: oats.id },
    { from: rice.id, to: jam.id },
  ],
};

const build = (state: Pantry) => buildMap(state, sources);
const ends = (map: ReturnType<typeof build>) => map.links.map(({ from, to }) => [from, to]);

describe("buildMap", () => {
  it("places, nests, orders and links the nodes of the kinds it is given", () => {
    const map = build(pantry);

    expect(map.nodes.get(jam.id)).toMatchObject({ kind: "jar", parent: top.id });
    expect(map.nodes.get(top.id)).toMatchObject({ kind: "shelf", parent: null });
    expect(Object.fromEntries(map.children)).toEqual({
      chief: [top.id, low.id],
      [top.id]: [rice.id, jam.id],
      [low.id]: [oats.id],
    });
    expect(map.links).toHaveLength(2);
    expect(map.links.every((link) => link.kind === "jar")).toBe(true);
  });

  it("orders equal positions by id, keeps the first of a repeated id and drops a dangling link", () => {
    const map = build({
      shelves: [top, { ...low, order: top.order }, { ...top, label: "Second top" }],
      jars: [jam],
      refills: [{ from: jam.id, to: "jar:home:gone" }],
    });

    expect(map.children.get("chief")).toEqual([low.id, top.id]);
    expect(map.nodes.get(top.id)?.words).toBe("Top shelf");
    expect(map.links).toEqual([]);
  });

  it("keeps a node with a missing parent or a looping chain at the top of its column", () => {
    const lost = { ...jam, inside: "shelf:home:gone" };
    const first = { ...rice, inside: oats.id };
    const second = { ...oats, inside: rice.id };
    const under = { id: "jar:home:lid", label: "Lid", order: 3, inside: rice.id };
    const itself = { id: "jar:home:self", label: "Self", order: 4, inside: "jar:home:self" };

    const map = build({ shelves: [], jars: [lost, first, second, under, itself], refills: [] });

    expect(Object.fromEntries(map.children)).toEqual({
      talk: [second.id, first.id, lost.id, itself.id],
      [rice.id]: [under.id],
    });
    for (const id of [lost.id, first.id, second.id, itself.id]) {
      expect(map.nodes.get(id)?.parent).toBeNull();
    }
  });
});

describe("reuseMap", () => {
  it("returns the previous map when the same state is built again", () => {
    const previous = reuseMap(null, build(pantry));

    expect(reuseMap(previous, build(structuredClone(pantry)))).toBe(previous);
  });

  it("replaces only the node that starts waiting", () => {
    const previous = build(pantry);
    const next = reuseMap(
      previous,
      build({ ...pantry, jars: [{ ...jam, waiting: true }, rice, oats] }),
    );

    expect(next).not.toBe(previous);
    expect(next.nodes.get(jam.id)).not.toBe(previous.nodes.get(jam.id));
    expect(next.nodes.get(jam.id)?.needsYou).toBe(true);
    for (const id of [top.id, low.id, rice.id, oats.id]) {
      expect(next.nodes.get(id)).toBe(previous.nodes.get(id));
    }
    for (const key of ["chief", top.id, low.id]) {
      expect(next.children.get(key)).toBe(previous.children.get(key));
    }
    expect(next.links).toHaveLength(2);
    next.links.forEach((link, index) => expect(link).toBe(previous.links[index]));
  });

  it("drops a removed node and keeps the parts it was not in", () => {
    const previous = build(pantry);
    const next = reuseMap(previous, build({ ...pantry, jars: [jam, rice] }));

    expect(next.nodes.has(oats.id)).toBe(false);
    expect(next.children.has(low.id)).toBe(false);
    expect(next.children.get(top.id)).toBe(previous.children.get(top.id));
    expect(ends(next)).toEqual([[rice.id, jam.id]]);
  });
});

describe("driverHeardAt", () => {
  const heard = "2026-12-20T08:00:00.000Z";
  const later = "2026-12-20T08:10:00.000Z";
  const working = {
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    runtime: { status: "running" },
    updatedAt: later,
  } as unknown as NonNullable<Parameters<typeof driverHeardAt>[1]>;

  it("takes the later sign of life of a working driver", () => {
    expect(driverHeardAt(heard, working)).toBe(later);
    expect(driverHeardAt(later, { ...working, updatedAt: heard })).toBe(later);
  });

  it("says nothing about a driver whose quiet is expected", () => {
    expect(driverHeardAt(null, working)).toBeNull();
    expect(driverHeardAt(heard, { ...working, hasPendingApprovals: true })).toBeNull();
    // Its own turn ended; a helper on another machine still runs.
    expect(driverHeardAt(heard, { ...working, runtime: null, remoteWorking: true })).toBeNull();
  });
});

describe("visibleMap", () => {
  it("keeps a search match, what it sits in and links between what remains", () => {
    const map = visibleMap(build(pantry), { needsYou: false, query: " PLUM " });

    expect([...map.nodes.keys()].sort()).toEqual([jam.id, top.id]);
    expect(Object.fromEntries(map.children)).toEqual({ chief: [top.id], [top.id]: [jam.id] });
    expect(map.links).toEqual([]);
  });

  it("keeps what is under a search match, and only the waiting part when asked", () => {
    const map = build({ ...pantry, jars: [{ ...jam, waiting: true }, rice, oats] });

    const found = visibleMap(map, { needsYou: false, query: "top shelf" });
    expect(Object.fromEntries(found.children)).toEqual({
      chief: [top.id],
      [top.id]: [rice.id, jam.id],
    });

    const waiting = visibleMap(map, { needsYou: true, query: "top shelf" });
    expect([...waiting.nodes.keys()].sort()).toEqual([jam.id, top.id]);
  });

  it("keeps only what waits for the person, and search narrows that further", () => {
    const map = build({
      ...pantry,
      jars: [{ ...jam, waiting: true }, { ...rice, waiting: true }, oats],
    });

    const waiting = visibleMap(map, { needsYou: true, query: "" });
    expect([...waiting.nodes.keys()].sort()).toEqual([jam.id, rice.id, top.id]);
    expect(ends(waiting)).toEqual([[rice.id, jam.id]]);

    expect([...visibleMap(map, { needsYou: true, query: "rice" }).nodes.keys()].sort()).toEqual([
      rice.id,
      top.id,
    ]);
    expect(visibleMap(map, { needsYou: true, query: "oats" }).nodes.size).toBe(0);
  });

  it("returns the map itself when nothing is filtered", () => {
    const map = build(pantry);

    expect(visibleMap(map, { needsYou: false, query: "  " })).toBe(map);
  });
});
