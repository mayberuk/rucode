import { expect, vi } from "vite-plus/test";
import { cdp, page, type Locator } from "vite-plus/test/browser";

// Not CDP touch emulation: turning that off leaves the shared page with no pointer at all, and
// hover then fails in every test file that runs after it.
export function coarsePointer(): Disposable {
  const coarse = /\((?:any-)?pointer: coarse\)/g;
  const forced = (query: string) => query.replace(coarse, "(min-width: 0px)");
  const restore: Array<() => void> = [];
  const visit = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if (rule instanceof CSSMediaRule) {
        const query = rule.media.mediaText;
        if (forced(query) !== query) {
          rule.media.mediaText = forced(query);
          restore.push(() => (rule.media.mediaText = query));
        }
      }
      if ("cssRules" in rule) visit(rule.cssRules as CSSRuleList);
    }
  };
  for (const sheet of document.styleSheets) visit(sheet.cssRules);
  const matchMedia = window.matchMedia.bind(window);
  const spy = vi
    .spyOn(window, "matchMedia")
    .mockImplementation((query) => matchMedia(forced(query)));
  return {
    [Symbol.dispose]() {
      spy.mockRestore();
      restore.forEach((undo) => undo());
    },
  };
}
export async function phone(): Promise<AsyncDisposable> {
  await page.viewport(390, 844);
  const pointer = coarsePointer();
  return {
    async [Symbol.asyncDispose]() {
      pointer[Symbol.dispose]();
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
