import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render, stubGlobal } from "../../../test/render";
import { PhoneSetup } from "./IphoneSteps";

it("points to the next step on the phone, sends a test only after subscribing, and can turn it off", async () => {
  await page.viewport(390, 844);
  let installed = false;
  let subscribed = false;
  const notification = { permission: "default" };
  const showNotification = vi.fn(async () => {});
  const unsubscribe = vi.fn(async () => {
    subscribed = false;
    return true;
  });
  const worker = {
    showNotification,
    pushManager: {
      getSubscription: async () =>
        subscribed ? { endpoint: "https://example.org/push", unsubscribe } : null,
    },
  };
  using _worker = vi.spyOn(navigator, "serviceWorker", "get").mockReturnValue({
    getRegistration: async () => worker,
  } as unknown as ServiceWorkerContainer);
  using _permission = stubGlobal("Notification", notification);
  using _push = stubGlobal("PushManager", vi.fn());
  using _agent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone");
  using _display = vi.spyOn(window, "matchMedia").mockImplementation(
    (query) =>
      ({
        matches: installed && query === "(display-mode: standalone)",
        addEventListener() {},
        removeEventListener() {},
      }) as unknown as MediaQueryList,
  );
  const connect = vi.fn(async () => {
    notification.permission = "granted";
    subscribed = true;
    return "subscribed" as const;
  });
  const disconnect = vi.fn(async () => {});
  await using _screen = await render(
    <PhoneSetup connect={connect} disconnect={disconnect} disabled={false} />,
  );
  const current = () => document.querySelector('li[aria-current="step"]')?.textContent;
  expect(current()).toContain("Add to Home Screen");
  expect(connect).not.toHaveBeenCalled();
  installed = true;
  await act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(current()).toContain("allow notifications");
  const test = page.getByRole("button", { name: "Send a test" });
  await expect.element(test).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: "Allow notifications" }));
  await userEvent.click(test);
  await expect.element(page.getByText("Test sent")).toBeVisible();
  expect(showNotification).toHaveBeenCalledWith(
    "Chief",
    expect.objectContaining({ data: { path: "/chief" } }),
  );
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  await userEvent.click(page.getByRole("button", { name: "Turn off" }));
  await expect.element(test).not.toBeInTheDocument();
  expect(disconnect).toHaveBeenCalledWith("https://example.org/push");
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("gives the way out of a refused permission and explains a missing push API", async () => {
  using _agent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone");
  using _display = vi.spyOn(window, "matchMedia").mockReturnValue({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  } as unknown as MediaQueryList);
  using _permission = stubGlobal("Notification", { permission: "denied" });
  await using _screen = await render(
    <PhoneSetup connect={vi.fn()} disconnect={vi.fn()} disabled={false} />,
  );
  await expect.element(page.getByText("Blocked")).toBeVisible();
  await expect
    .element(page.getByRole("status"))
    .toHaveTextContent(
      "In Settings, open Notifications, then RuCode and turn on Allow Notifications.",
    );
  using _push = stubGlobal("PushManager", undefined);
  await act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await expect.element(page.getByText("Unsupported")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Allow notifications" }))
    .not.toBeInTheDocument();
});
