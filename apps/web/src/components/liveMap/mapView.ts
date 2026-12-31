import type { LiveMap, MapColumn, MapLink, MapNode } from "@t3tools/client-runtime/state/live-map";
import { foldChildren } from "@t3tools/client-runtime/state/live-map/fold";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";

export const MAP_COLUMNS: ReadonlyArray<MapColumn> = ["talk", "chief", "coordinators"];

const COLUMN_FOLD = 24;
const CHILD_FOLD = 12;
const NONE: ReadonlyArray<string> = [];

export interface MapFold {
  readonly shown: ReadonlyArray<string>;
  readonly hidden: number;
  /** The person opened this fold, so it can be closed again. */
  readonly opened: boolean;
}

export interface MapView {
  readonly columns: Atom.Atom<Readonly<Record<MapColumn, ReadonlyArray<string>>>>;
  readonly links: Atom.Atom<ReadonlyArray<MapLink>>;
  readonly node: (id: string) => Atom.Atom<MapNode | null>;
  /** Keyed by a parent id or a column name. */
  readonly shown: (key: string) => Atom.Atom<MapFold>;
  readonly opened: (key: string) => Atom.Writable<boolean>;
}

// An atom tells its readers only when `equals` says its value changed.
const steady = <A>(atom: Atom.Atom<A>) =>
  Atom.withEquality(atom, (left: A, right: A) => Equal.equals(left, right));

/** Call once per map and keep the result: the canvas subscribes to the atoms it hands out. */
export function mapView(
  map: Atom.Atom<LiveMap>,
  unfoldAll: Atom.Atom<boolean> = Atom.make(false),
): MapView {
  const opened = Atom.family((_key: string) => Atom.make(false));
  return {
    columns: steady(
      Atom.make((get) => {
        const { children } = get(map);
        return {
          talk: children.get("talk") ?? NONE,
          chief: children.get("chief") ?? NONE,
          coordinators: children.get("coordinators") ?? NONE,
        };
      }),
    ),
    links: steady(Atom.make((get) => get(map).links)),
    node: Atom.family((id: string) => steady(Atom.make((get) => get(map).nodes.get(id) ?? null))),
    shown: Atom.family((key: string) =>
      steady(
        Atom.make((get): MapFold => {
          const current = get(map);
          const ids = current.children.get(key) ?? NONE;
          const limit = (MAP_COLUMNS as ReadonlyArray<string>).includes(key)
            ? COLUMN_FOLD
            : CHILD_FOLD;
          const folded = foldChildren({ ids, map: current, limit, open: get(unfoldAll) });
          return folded.hidden > 0 && get(opened(key))
            ? { shown: ids, hidden: 0, opened: true }
            : { ...folded, opened: false };
        }),
      ),
    ),
    opened,
  };
}
