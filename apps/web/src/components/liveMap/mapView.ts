import {
  doneKey,
  type LiveMap,
  type MapColumn,
  type MapLink,
  type MapNode,
} from "@t3tools/client-runtime/state/live-map";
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

export interface MapDone {
  readonly ids: ReadonlyArray<string>;
  /** Of those, the ones on the picked machine, or all of them. */
  readonly count: number;
  readonly open: boolean;
  /** Held open by a search, so it cannot be closed by hand. */
  readonly held: boolean;
  /** None of them is on the picked machine. */
  readonly away: boolean;
}

export interface MapView {
  /** Whether a column has anything to draw. */
  readonly filled: Atom.Atom<Readonly<Record<MapColumn, boolean>>>;
  readonly links: Atom.Atom<ReadonlyArray<MapLink>>;
  readonly node: (id: string) => Atom.Atom<MapNode | null>;
  /** Keyed by a parent id or a column name. */
  readonly shown: (key: string) => Atom.Atom<MapFold>;
  readonly done: (key: string) => Atom.Atom<MapDone>;
  /** Also holds whether the done row of a key is open, by its `doneKey`. */
  readonly opened: (key: string) => Atom.Writable<boolean>;
  /** The picked machine: lines with an end anywhere else step back. */
  readonly machine: Atom.Atom<string | null>;
}

// An atom tells its readers only when `equals` says its value changed.
const steady = <A>(atom: Atom.Atom<A>) =>
  Atom.withEquality(atom, (left: A, right: A) => Equal.equals(left, right));

/** Call once per map and keep the result: the canvas subscribes to the atoms it hands out. */
export function mapView(
  map: Atom.Atom<LiveMap>,
  unfoldAll: Atom.Atom<boolean> = Atom.make(false),
  machine: Atom.Atom<string | null> = Atom.make(null),
): MapView {
  const opened = Atom.family((_key: string) => Atom.make(false));
  return {
    filled: steady(
      Atom.make((get) => {
        const { children } = get(map);
        const has = (column: MapColumn) => children.has(column) || children.has(doneKey(column));
        return { talk: has("talk"), chief: has("chief"), coordinators: has("coordinators") };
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
    done: Atom.family((key: string) =>
      steady(
        Atom.make((get): MapDone => {
          const { children, nodes } = get(map);
          const ids = children.get(doneKey(key)) ?? NONE;
          const picked = get(machine);
          const here = ids.filter((id) => picked === null || nodes.get(id)?.machine === picked);
          const held = get(unfoldAll);
          return {
            ids,
            count: here.length || ids.length,
            open: held || get(opened(doneKey(key))),
            held,
            away: here.length === 0,
          };
        }),
      ),
    ),
    opened,
    machine,
  };
}
