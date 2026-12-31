import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import type { PoolTurnInput } from "@t3tools/shared/accountPools";
import { useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { OwnerWindowContext } from "../../lib/ownerWindow";
import { act, render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { PortalContainerContext } from "../ui/portal-container";
import { ProviderModelPicker } from "./ProviderModelPicker";

const instanceId = ProviderInstanceId.make("codex");

function Picker({
  keybindings = [],
  accountInput,
}: {
  keybindings?: ResolvedKeybindingsConfig;
  accountInput?: PoolTurnInput;
}) {
  const [model, setModel] = useState("original");
  return (
    <>
      <output aria-label="Selected model">{model}</output>
      <ProviderModelPicker
        environmentId={null}
        accountInput={accountInput}
        activeInstanceId={instanceId}
        model={model}
        lockedProvider={null}
        instanceEntries={deriveProviderInstanceEntries([
          {
            instanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: accountInput
              ? [{ slug: "original", name: "Original model", isCustom: false, capabilities: {} }]
              : [],
            slashCommands: [],
            skills: [],
          },
        ])}
        keybindings={keybindings}
        modelOptionsByInstance={
          new Map([
            [
              instanceId,
              [
                { slug: "original", name: "Original model" },
                { slug: "target", name: "Target model" },
              ],
            ],
          ])
        }
        settingLabel="Fallback model"
        onInstanceModelChange={(_, selected) => setModel(selected)}
      />
    </>
  );
}

it("names the account that can run the model and prevents keyboard selection when pinned elsewhere", async () => {
  const environmentId = EnvironmentId.make("test");
  const stamp = { by: environmentId, at: 1 };
  const existence = { stamp, removed: false };
  const poolId = AccountPoolKey.make("personal");
  const home = AccountKey.make("Home"),
    spare = AccountKey.make("Spare");
  const keys = [home, spare];
  const facts: PoolTurnInput = {
    book: {
      version: 1,
      accounts: keys.map((key) => ({
        key,
        provider: "codex",
        kind: "plan",
        owner: "personal",
        existence,
        settings: { stamp, name: key, icon: "house", color: "#aaaaaa" },
      })),
      pools: [
        {
          id: poolId,
          provider: "codex",
          existence: { ...existence, replacedBy: null },
          settings: {
            name: "Personal",
            owner: "personal",
            switchAutomatically: true,
            stamp,
            keep: { _tag: "percent", left: 2 },
          },
        },
      ],
      memberships: keys.map((accountKey) => ({
        accountKey,
        poolId,
        existence: { ...existence, crossingAcceptedAt: null },
        settings: { backup: false, keep: null, order: 0, stamp },
      })),
      instances: [],
      machineDefaults: [],
    },
    environmentId,
    provider: "codex",
    thread: { accountPool: { poolId, from: "thread" } },
    currentAccountKey: home,
    signIns: keys.map((accountKey) => ({
      accountKey,
      instanceId: accountKey === home ? instanceId : ProviderInstanceId.make("codex2"),
      origin: "addAccount",
      status: "signedIn",
      mismatchKind: null,
      observedAccountKey: accountKey,
      loginExpiresAt: null,
      boundaryOverride: false,
      eligibleForAutomatic: true,
      checkedAt: null,
    })),
    model: "original",
    readings: [],
    turnedOff: new Set(),
    withoutMemory: new Set(),
    withoutModel: new Set(),
    now: DateTime.makeUnsafe(0),
    projectPoolId: null,
    parentPoolId: null,
    lastRunEndedAt: null,
    choiceMadeAt: null,
    backgroundWork: false,
    midTurnLimit: null,
  };
  await using screen = await render(<Picker accountInput={facts} />);
  await page.getByRole("button", { name: "Fallback model: Original model" }).click();
  const target = page.getByRole("option", { name: /Target model/ });
  await expect.element(target.getByText("runs on Spare", { exact: true })).toBeVisible();
  await screen.rerender(
    <Picker
      accountInput={{
        ...facts,
        thread: { ...facts.thread, accountChoice: { _tag: "pinned", accountKey: home } },
      }}
    />,
  );
  await expect
    .element(
      target.getByText("This thread is pinned to Home, which cannot use Target model.", {
        exact: true,
      }),
    )
    .toBeVisible();
  await expect.element(target).toHaveAttribute("aria-disabled", "true");
  await page.getByPlaceholder("Search models...").fill("Target");
  await userEvent.keyboard("{Enter}");
  await expect
    .element(screen.getByRole("status", { name: "Selected model" }))
    .toHaveTextContent("original");
});

it("keeps composition keys out of model selection and dismissal", async () => {
  await using screen = await render(<Picker />);
  await page.getByRole("button", { name: "Fallback model: Original model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await search.fill("Target");
  await expect.element(page.getByRole("option", { name: /Target model/ })).toBeVisible();

  for (const nativeEvent of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ["Enter", "Escape"]) {
      const event = new KeyboardEvent("keydown", {
        key,
        ...nativeEvent,
        bubbles: true,
        cancelable: true,
      });
      await act(() => search.element().dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      await expect.element(search).toBeVisible();
      await expect
        .element(screen.getByRole("status", { name: "Selected model" }))
        .toHaveTextContent("original");
    }
  }

  await userEvent.keyboard("{Enter}");
  await expect.element(search).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("status", { name: "Selected model" }))
    .toHaveTextContent("target");
  await page.getByRole("button", { name: "Fallback model: Target model" }).click();
  await expect.element(search).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
});

it("locks background scroll on the owning pop-out window instead of the main window", async () => {
  const popout = window.open("about:blank", "", "popup,width=640,height=480");
  if (popout === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popout.close() };

  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popout}>
        <PortalContainerContext value={popout.document.body}>
          <Picker />
        </PortalContainerContext>
      </OwnerWindowContext>,
      popout.document.body,
    ),
  );

  const trigger = popout.document.querySelector<HTMLButtonElement>(
    'button[aria-label="Fallback model: Original model"]',
  );
  if (trigger === null) throw new Error("expected model picker trigger in pop-out");
  await act(() => trigger.click());
  const pickerContent = await vi.waitFor(() => {
    const node = popout.document.querySelector<HTMLElement>("[data-model-picker-content]");
    expect(node).not.toBeNull();
    return node!;
  });

  const PopoutWheelEvent = (popout as typeof window).WheelEvent;
  const wheel = (target: EventTarget, Wheel: typeof WheelEvent = PopoutWheelEvent) => {
    const event = new Wheel("wheel", { bubbles: true, cancelable: true, deltaY: 120 });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };

  expect(wheel(popout.document.body)).toBe(true);
  expect(popout.document.body.style.overflow).toBe("hidden");
  expect(wheel(pickerContent)).toBe(false);
  expect(wheel(document.body, WheelEvent)).toBe(false);
  expect(document.body.style.overflow).not.toBe("hidden");

  await act(() => trigger.click());
  await vi.waitFor(() =>
    expect(popout.document.querySelector("[data-model-picker-content]")).toBeNull(),
  );
  expect(wheel(popout.document.body)).toBe(false);
  expect(popout.document.body.style.overflow).toBe("");
});
