import { expect } from "vite-plus/test";
import { cdp, page, type Locator } from "vite-plus/test/browser";

export async function phone(): Promise<AsyncDisposable> {
  await page.viewport(390, 844);
  const session = cdp();
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  return {
    async [Symbol.asyncDispose]() {
      await session.send("Emulation.setTouchEmulationEnabled", { enabled: false });
      await page.viewport(1280, 800);
    },
  };
}
export async function tap(target: Locator) {
  await expect.element(target).toBeVisible();
  target.element().scrollIntoView({ block: "nearest" });
  const rect = target.element().getBoundingClientRect();
  const x = rect.x + rect.width / 2,
    y = rect.y + rect.height / 2;
  const hit = document.elementFromPoint(x, y);
  expect(target.element().contains(hit)).toBe(true);
  const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
  const session = cdp();
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: x + frame.left, y: y + frame.top }],
  });
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}
export function fits(element: Element) {
  const rect = element.getBoundingClientRect();
  expect(rect.left).toBeGreaterThanOrEqual(0);
  expect(rect.right).toBeLessThanOrEqual(window.innerWidth);
  expect(rect.bottom).toBeLessThanOrEqual(window.innerHeight);
  expect(rect.top).toBeGreaterThanOrEqual(0);
  expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
}
