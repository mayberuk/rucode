import "~/index.css";

import { isDriverTroubled } from "@t3tools/client-runtime/state/sidebar-profiles/arrange";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { CoordinatorSnapshot } from "@t3tools/contracts/coordinator";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../../test/render";
import { makeThreadFixture } from "../../../test-fixtures";
import { CoordinatorTile } from "./CoordinatorTile";
import { DriverFoldList, type DriverRowItem } from "./DriverRow";

const ENV = EnvironmentId.make("environment-devbox");
const NOW = new Date(2026, 11, 14, 12, 50).getTime();
const thread = makeThreadFixture({
  environmentId: ENV,
  id: ThreadId.make("driver"),
  title: "Checkout",
});

function row(overrides: Partial<DriverRowItem>) {
  const item: DriverRowItem = { thread, pill: null, fact: null, spend: null, ...overrides };
  return <DriverFoldList id="drivers" open drivers={[item]} nowMs={NOW} compact={false} />;
}

function tile(expanded: boolean, driverAsk: "question" | "approval" | null) {
  return (
    <CoordinatorTile
      environmentId={ENV}
      name={null}
      feed={{
        kind: "live",
        snapshot: { coordinatorThreadId: ThreadId.make("chief") } as CoordinatorSnapshot,
        receivedAt: new Date(NOW),
      }}
      connection={{ phase: "connected", error: null }}
      ask={null}
      driverCount={1}
      driverAsk={driverAsk && { kind: driverAsk, text: null, more: 0, askedAt: null }}
      nowMs={NOW}
      expanded={expanded}
      driverListId="drivers"
      onToggleDrivers={() => {}}
    />
  );
}

describe("driver marks", () => {
  it("shows a driver's question with the question icon", async () => {
    await using screen = await render(
      row({ ask: { kind: "question", text: "Ship it?", more: 0, askedAt: null } }),
    );

    expect(screen.container.querySelector("li a")!.textContent).toBe("Checkout");
    await expect.element(screen.getByRole("img", { name: "Has a question" })).toBeVisible();
    expect(screen.container.querySelector(".lucide-triangle-alert")).toBeNull();
  });

  it("marks a troubled driver with the warning triangle", async () => {
    await using screen = await render(row({ troubled: true }));

    expect(screen.container.querySelector("li a")!.textContent).toBe("CheckoutRun failed");
    expect(screen.container.querySelector(".lucide-triangle-alert")).not.toBeNull();
  });

  it("marks the folded coordinator row while a driver is asking", async () => {
    await using screen = await render(tile(false, "approval"));
    const mark = screen.getByRole("img", { name: "Waiting on you" });
    await expect.element(mark).toBeVisible();
    const approval = mark.element().innerHTML;
    await screen.rerender(tile(false, "question"));
    expect(mark.element().innerHTML).not.toBe(approval);

    await screen.rerender(tile(true, "question"));
    await expect.element(mark).not.toBeInTheDocument();

    await screen.rerender(tile(false, null));
    await expect.element(mark).not.toBeInTheDocument();
  });

  it.each([
    { kind: "coordinator", troubled: false },
    { kind: "dispatch-decision", troubled: false },
    { kind: "usage-limit", troubled: true },
  ] as const)("waiting on $kind is troubled: $troubled", ({ kind, troubled }) => {
    const record = {
      waitingOn: { value: { kind, label: "waiting", since: "2026-12-14T12:00:00.000Z" } },
      pullRequests: { value: null },
    } as Parameters<typeof isDriverTroubled>[2];

    expect(isDriverTroubled(thread, null, record)).toBe(troubled);
  });
});
