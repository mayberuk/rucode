import { sameData } from "../sameData.ts";

export type MapColumn = "talk" | "chief" | "coordinators";

export interface MapNode {
  /**
   * Starts `<kind>:`. A column's list and a card's list share one set of keys, so an id that
   * equals a column name draws itself inside itself until the page runs out of memory.
   */
  readonly id: string;
  readonly kind: string;
  readonly column: MapColumn;
  /** The node whose card this one is drawn inside. */
  readonly parent: string | null;
  readonly needsYou: boolean;
  /** What search reads. */
  readonly words: string;
  /** Ascending. Never derived from status, so that a status change does not move a card. */
  readonly order: number;
}

export interface MapLink {
  readonly id: string;
  readonly kind: string;
  readonly from: string;
  readonly to: string;
}

export interface LiveMap {
  readonly nodes: ReadonlyMap<string, MapNode>;
  /** Keyed by a parent id or a column name. A key with no children is absent. */
  readonly children: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly links: ReadonlyArray<MapLink>;
}

export type MapSource<S> = (state: S) => {
  readonly nodes: ReadonlyArray<Omit<MapNode, "kind">>;
  readonly links?: ReadonlyArray<Pick<MapLink, "from" | "to">>;
};

const compareIds = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

function parentsLoop(start: MapNode, nodes: ReadonlyMap<string, MapNode>): boolean {
  const seen = new Set<string>();
  let id = start.parent;
  while (id !== null && !seen.has(id)) {
    if (id === start.id) return true;
    seen.add(id);
    id = nodes.get(id)?.parent ?? null;
  }
  return false;
}

export function buildMap<S>(state: S, sources: Record<string, MapSource<S>>): LiveMap {
  const given = new Map<string, MapNode>();
  const wanted = new Map<string, MapLink>();
  for (const [kind, source] of Object.entries(sources)) {
    const result = source(state);
    for (const node of result.nodes) {
      if (!given.has(node.id)) given.set(node.id, { ...node, kind });
    }
    for (const { from, to } of result.links ?? []) {
      const id = `${kind}:${from}->${to}`;
      wanted.set(id, { id, kind, from, to });
    }
  }

  const nodes = new Map<string, MapNode>();
  for (const node of given.values()) {
    const cut = node.parent !== null && (!given.has(node.parent) || parentsLoop(node, given));
    nodes.set(node.id, cut ? { ...node, parent: null } : node);
  }

  const children = new Map<string, Array<string>>();
  const ordered = [...nodes.values()].sort(
    (left, right) => left.order - right.order || compareIds(left.id, right.id),
  );
  for (const node of ordered) {
    const key = node.parent ?? node.column;
    const siblings = children.get(key);
    if (siblings) siblings.push(node.id);
    else children.set(key, [node.id]);
  }

  const links = [...wanted.values()]
    .filter((link) => nodes.has(link.from) && nodes.has(link.to))
    .sort((left, right) => compareIds(left.id, right.id));

  return { nodes, children, links };
}

function reuseValues<V>(
  previous: ReadonlyMap<string, V>,
  next: ReadonlyMap<string, V>,
): ReadonlyMap<string, V> {
  let unchanged = previous.size === next.size;
  const values = new Map<string, V>();
  for (const [key, value] of next) {
    const old = previous.get(key);
    const kept = old !== undefined && sameData(old, value) ? old : value;
    if (kept !== old) unchanged = false;
    values.set(key, kept);
  }
  return unchanged ? previous : values;
}

export function reuseMap(previous: LiveMap | null, next: LiveMap): LiveMap {
  if (previous === null) return next;
  const nodes = reuseValues(previous.nodes, next.nodes);
  const children = reuseValues(previous.children, next.children);
  const previousLinks = new Map(previous.links.map((link) => [link.id, link]));
  const reusedLinks = next.links.map((link) => previousLinks.get(link.id) ?? link);
  const links =
    reusedLinks.length === previous.links.length &&
    reusedLinks.every((link, index) => link === previous.links[index])
      ? previous.links
      : reusedLinks;
  return nodes === previous.nodes && children === previous.children && links === previous.links
    ? previous
    : { nodes, children, links };
}

export function visibleMap(map: LiveMap, filter: { needsYou: boolean; query: string }): LiveMap {
  const query = filter.query.trim().toLowerCase();
  if (!filter.needsYou && query === "") return map;

  // A match also shows what is under it.
  const found = (node: MapNode): boolean => {
    if (node.words.toLowerCase().includes(query)) return true;
    const parent = node.parent === null ? undefined : map.nodes.get(node.parent);
    return parent !== undefined && found(parent);
  };
  const nodes = new Map<string, MapNode>();
  for (const match of map.nodes.values()) {
    if (filter.needsYou && !match.needsYou) continue;
    if (!found(match)) continue;
    let node: MapNode | undefined = match;
    while (node && !nodes.has(node.id)) {
      nodes.set(node.id, node);
      node = node.parent === null ? undefined : map.nodes.get(node.parent);
    }
  }

  const children = new Map<string, ReadonlyArray<string>>();
  for (const [key, ids] of map.children) {
    const kept = ids.filter((id) => nodes.has(id));
    if (kept.length > 0) children.set(key, kept.length === ids.length ? ids : kept);
  }

  const links = map.links.filter((link) => nodes.has(link.from) && nodes.has(link.to));

  return { nodes, children, links };
}
