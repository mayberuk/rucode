import type { LiveMap } from "./model.ts";

/** The first `limit` ids, plus any later one that needs the person or holds a node that does. */
export function foldChildren(input: {
  readonly ids: ReadonlyArray<string>;
  readonly map: LiveMap;
  readonly limit: number;
  readonly open: boolean;
}): { readonly shown: ReadonlyArray<string>; readonly hidden: number } {
  const { ids, map, limit, open } = input;
  if (open || ids.length <= limit) return { shown: ids, hidden: 0 };
  const waiting = (id: string): boolean =>
    map.nodes.get(id)?.needsYou === true || (map.children.get(id)?.some(waiting) ?? false);
  const shown = ids.filter((id, index) => index < limit || waiting(id));
  return { shown, hidden: ids.length - shown.length };
}
