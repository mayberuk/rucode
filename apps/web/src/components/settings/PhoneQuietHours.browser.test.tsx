import "~/index.css";

import { DEFAULT_SERVER_SETTINGS, WS_METHODS, type ServerSettingsPatch } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import {
  answerRpc,
  installFakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";

await installFakeDriver();
const { finishTestAfter, loadRoutes, openApp } = await import("../../../test/openApp");
const { appAtomRegistry } = await import("~/rpc/atomRegistry");
await loadRoutes("/settings/general");

/** A server that keeps what is saved to it, so that a second `open` is a reload. */
async function settingsServer(initial: ServerSettingsPatch = {}) {
  await using stack = new AsyncDisposableStack();
  finishTestAfter(stack);
  await page.viewport(1280, 800);
  appAtomRegistry.reset();
  stack.defer(() => appAtomRegistry.reset());
  let settings: Record<string, unknown> = { ...initial };
  const saved: ServerSettingsPatch[] = [];
  const serve = () => installFakeEnvironment([threadWithHistory("thread-work", 1)], { settings });
  stack.use(serve());
  stack.use(
    answerRpc(WS_METHODS.serverUpdateSettings, (input: { patch: ServerSettingsPatch }) => {
      saved.push(input.patch);
      settings = { ...settings, ...input.patch };
      serve();
      return Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, ...settings });
    }),
  );
  stack.use(
    answerRpc(WS_METHODS.scheduledTasksSubscribe, () =>
      Stream.concat(Stream.succeed({ tasks: [], timeZone: "Europe/Berlin" }), Stream.never),
    ),
  );
  const owned = stack.move();
  return {
    saved,
    open: () => {
      appAtomRegistry.reset();
      return openApp("/settings/general");
    },
    stored: () => settings,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

const heading = () => page.getByRole("heading", { name: "Quiet hours on the phone" });
const toggle = () => page.getByRole("switch", { name: "Quiet hours on the phone" });
const from = () => page.getByLabelText("From", { exact: true });
const to = () => page.getByLabelText("To", { exact: true });

it("is on from 22:00 to 07:00 by default, in the server's time zone", async () => {
  await using server = await settingsServer();
  await using _screen = await server.open();

  await expect.element(toggle()).toHaveAttribute("aria-checked", "true");
  await expect.element(from()).toHaveValue("22:00");
  await expect.element(to()).toHaveValue("07:00");
  await expect.element(from()).toHaveAttribute("type", "time");
  await expect.element(to()).toHaveAttribute("type", "time");
  await expect.element(page.getByText("Europe/Berlin")).toBeVisible();
  expect(server.saved).toEqual([]);
});

it("saves the switch, hides the times while off and stays off after a reload", async () => {
  await using server = await settingsServer();
  {
    await using _screen = await server.open();
    await userEvent.click(toggle());
    await expect.element(from()).not.toBeInTheDocument();
    await expect.element(to()).not.toBeInTheDocument();
    expect(server.saved).toEqual([{ phoneQuietHoursEnabled: false }]);
  }

  await using _reloaded = await server.open();
  await expect.element(toggle()).toHaveAttribute("aria-checked", "false");
  await expect.element(from()).not.toBeInTheDocument();
});

it.each([
  { field: "From", patch: { phoneQuietHoursFrom: "23:30" }, value: "23:30" },
  { field: "To", patch: { phoneQuietHoursTo: "06:15" }, value: "06:15" },
])("saves $field when the field is left and shows it after a reload", async (row) => {
  await using server = await settingsServer();
  const field = () => page.getByLabelText(row.field, { exact: true });
  {
    await using _screen = await server.open();
    await field().fill(row.value);
    expect(server.saved).toEqual([]);
    await heading().click();
    await vi.waitFor(() => expect(server.saved).toEqual([row.patch]));
    await expect.element(field()).toHaveValue(row.value);
  }

  await using _reloaded = await server.open();
  await expect.element(field()).toHaveValue(row.value);
});

it("puts the last saved time back when a field is left empty", async () => {
  await using server = await settingsServer({ phoneQuietHoursFrom: "21:45" });
  await using _screen = await server.open();
  await expect.element(from()).toHaveValue("21:45");

  await from().fill("");
  await heading().click();

  await expect.element(from()).toHaveValue("21:45");
  expect(server.saved).toEqual([]);
});

it("names quiet hours when restoring the defaults and puts all three back", async () => {
  await using server = await settingsServer({
    phoneQuietHoursEnabled: false,
    phoneQuietHoursFrom: "20:00",
    phoneQuietHoursTo: "05:00",
  });
  await using _screen = await server.open();
  await expect.element(toggle()).toHaveAttribute("aria-checked", "false");

  await page.getByRole("button", { name: "Restore device defaults" }).click();
  await expect.element(page.getByText("This will reset: Quiet hours on the phone.")).toBeVisible();
  await page.getByRole("button", { name: "Confirm", exact: true }).click();

  await vi.waitFor(() =>
    expect(server.stored()).toMatchObject({
      phoneQuietHoursEnabled: true,
      phoneQuietHoursFrom: "22:00",
      phoneQuietHoursTo: "07:00",
    }),
  );
});
