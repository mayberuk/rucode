import "~/index.css";
import { it, expect } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { ComposerBannerStack } from "./ComposerBannerStack";

it("keeps every word of an account notice at phone width without expanding other notices", async () => {
  await page.viewport(390, 844);
  const title = "Every account in Personal development and testing is at its limit";
  const description =
    "Sends when North America development and testing is back, tomorrow at 4:25 PM";
  const item = {
    id: "accounts",
    variant: "warning",
    icon: null,
    title,
    description,
    wrap: true,
  } as const;
  await using screen = await render(
    <div className="w-80">
      <ComposerBannerStack
        items={[
          item,
          { ...item, id: "other", wrap: false, title: "Other", description: "Ordinary details" },
        ]}
      />
    </div>,
  );
  for (const text of [title, description]) {
    const el = screen.getByText(text).element();
    expect(el.scrollHeight).toBeLessThanOrEqual(el.clientHeight);
    expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth);
    expect(el.clientHeight).toBeGreaterThan(20);
    expect(el.getBoundingClientRect().right).toBeLessThanOrEqual(390);
  }
  expect(getComputedStyle(screen.getByText("Ordinary details").element()).position).toBe(
    "absolute",
  );
});
