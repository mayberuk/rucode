import { expect, it } from "vite-plus/test";

import { dismissContextMenu, showContextMenuFallback } from "./contextMenuFallback";

const LUCIDE_ORBIT = [
  { tag: "path", attrs: { d: "M20.341 6.484A10 10 0 0 1 10.266 21.85" } },
  { tag: "path", attrs: { d: "M3.659 17.516A10 10 0 0 1 13.74 2.152" } },
  { tag: "circle", attrs: { cx: "12", cy: "12", r: "3" } },
  { tag: "circle", attrs: { cx: "19", cy: "5", r: "2" } },
  { tag: "circle", attrs: { cx: "5", cy: "19", r: "2" } },
];

function iconOf(label: string) {
  const button = [...document.querySelectorAll("button")].find((b) => b.textContent === label);
  return button?.querySelector("svg") ?? null;
}

it("draws the lucide orbit icon for the coordinator actions", async () => {
  void showContextMenuFallback([
    { id: "coordinate", label: "Coordinate this", icon: "orbit" },
    { id: "unknown", label: "No icon", icon: "no-such-icon" },
  ]);
  using _menu = { [Symbol.dispose]: () => dismissContextMenu() };

  const svg = iconOf("Coordinate this");
  expect(svg).not.toBeNull();
  expect(
    [...svg!.children].map((child) => ({
      tag: child.tagName,
      attrs: Object.fromEntries([...child.attributes].map((a) => [a.name, a.value])),
    })),
  ).toEqual(LUCIDE_ORBIT);
  expect(iconOf("No icon")).toBeNull();
});
