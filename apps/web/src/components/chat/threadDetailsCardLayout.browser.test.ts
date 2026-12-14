import "~/index.css";

import { describe, expect, it } from "vite-plus/test";

import {
  fittingThreadDetailsHeight,
  resolveThreadDetailsCardDensity,
} from "./threadDetailsCardLayout";

function contentWith(blockHeights: ReadonlyArray<{ height: number; marker?: string }>) {
  const content = document.createElement("div");
  document.body.append(content);
  for (const { height, marker } of blockHeights) {
    const block = document.createElement("div");
    block.style.height = `${height}px`;
    if (marker !== undefined) block.setAttribute(marker, "");
    content.append(block);
  }
  return content;
}

describe("fittingThreadDetailsHeight", () => {
  it("leaves a tall coordinator panel body out of the height that decides density", () => {
    const withoutPanel = contentWith([{ height: 200 }]);
    const withTallPanel = contentWith([
      { height: 200 },
      { height: 900, marker: "data-coordinator-panel-body" },
    ]);

    const fitting = fittingThreadDetailsHeight(withTallPanel, withTallPanel.offsetHeight);

    expect(withTallPanel.offsetHeight).toBe(1100);
    expect(fitting).toBe(fittingThreadDetailsHeight(withoutPanel, withoutPanel.offsetHeight));
    expect(resolveThreadDetailsCardDensity(500, { full: fitting, compact: 0 })).toBe("full");
    withoutPanel.remove();
    withTallPanel.remove();
  });

  it("still counts content that is not a scrolling list", () => {
    const content = contentWith([{ height: 700 }]);

    expect(
      resolveThreadDetailsCardDensity(500, {
        full: fittingThreadDetailsHeight(content, content.offsetHeight),
        compact: 0,
      }),
    ).toBe("compact");
    content.remove();
  });
});
