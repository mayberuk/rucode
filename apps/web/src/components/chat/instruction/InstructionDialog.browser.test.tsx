import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DispatchInstructionRpcError,
  type DispatchInstruction,
  type DispatchInstructionAck,
  type DispatchInstructionEntry,
  type DispatchInstructionGiveResult,
  type DispatchInstructionList,
  type DispatchInstructionPreview,
} from "@t3tools/contracts/dispatchInstruction";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../../test/render";
import { InstructionDialog } from "./InstructionDialog";

const environmentId = EnvironmentId.make("devbox-env");
const driver = ThreadId.make("thread:checkout:driver");
const slug = "checkout";
const confirm = "Give stop to thread:checkout:driver of run checkout as biruk";

const state = vi.hoisted(() => ({
  permission: undefined as unknown,
  list: undefined as unknown,
  commands: {} as Record<string, (input: unknown) => Promise<unknown>>,
  subscriptions: [] as unknown[],
}));

vi.mock("./instructionState", () => ({
  dispatchInstructionAtoms: {
    preview: { label: "previewInstruction" },
    give: { label: "giveInstruction", permissionAtom: () => state.permission },
    instructions: (target: unknown) => {
      state.subscriptions.push(target);
      return state.list;
    },
  },
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand:
    (command: { label: string }) =>
    (input: unknown): Promise<unknown> =>
      state.commands[command.label]!(input),
}));
vi.mock("~/state/environments", () => ({
  useEnvironment: () => ({ label: "devbox" }),
}));

const preview: DispatchInstructionPreview = {
  confirm,
  digest: "sha256:0f",
  account: "biruk",
};

const instruction = (
  overrides: Partial<DispatchInstruction> & Pick<DispatchInstruction, "id">,
): DispatchInstruction => ({
  run: slug,
  threadId: driver,
  kind: "stop",
  text: "",
  digest: "sha256:0f",
  account: "biruk",
  machine: "devbox",
  requestId: "rq-earlier",
  operator: "rucode",
  confirm,
  givenAt: "2026-12-12T10:00:00.000Z",
  ...overrides,
});

const ack = (
  id: string,
  outcome: "accepted" | "declined",
  note: string,
): DispatchInstructionAck => ({
  id,
  outcome,
  note,
  threadId: driver,
  session: "session-1",
  account: "biruk",
  ackedAt: "2026-12-12T10:05:00.000Z",
});

const entry = (
  row: DispatchInstruction,
  answer: DispatchInstructionAck | null = null,
): DispatchInstructionEntry => ({
  instruction: row,
  state: answer === null ? "pending" : answer.outcome,
  ack: answer,
  verified: true,
  problem: "",
});

const list = (...entries: DispatchInstructionEntry[]): DispatchInstructionList => ({
  slug,
  entries,
});

const given = (
  row: DispatchInstruction,
  delivery: DispatchInstructionGiveResult["delivery"] = "started",
  deliveryMessage: string | null = null,
): DispatchInstructionGiveResult => ({
  instruction: row,
  duplicate: false,
  delivery,
  deliveryMessage,
});

const refusal = (reason: DispatchInstructionRpcError["reason"], dpCode: string, dpReason: string) =>
  AsyncResult.fail(
    new DispatchInstructionRpcError({
      reason,
      dpCode,
      dpReason,
      message: `dp said ${dpCode}/${dpReason}`,
    }),
  );

function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function setup(initial: DispatchInstructionList = list()) {
  const registry = AtomRegistry.make();
  const listAtom = Atom.make<AsyncResult.AsyncResult<DispatchInstructionList>>(
    AsyncResult.success(initial),
  );
  state.permission = Atom.make(true);
  state.list = listAtom;
  state.subscriptions = [];
  const previewCalls: unknown[] = [];
  const giveCalls: Array<{ input: { requestId: string; confirm: string; text: string } }> = [];
  state.commands = {
    previewInstruction: async (input) => {
      previewCalls.push(input);
      return AsyncResult.success(preview);
    },
    giveInstruction: async (input) => {
      giveCalls.push(input as (typeof giveCalls)[number]);
      return AsyncResult.success(given(instruction({ id: "ins-0123456789ab" })));
    },
  };
  return {
    registry,
    listAtom,
    previewCalls,
    giveCalls,
    [Symbol.dispose]: () => registry.dispose(),
  };
}

type Env = ReturnType<typeof setup>;

const renderDialog = (env: Env, props: { slug?: string } = { slug }) =>
  render(
    <RegistryContext.Provider value={env.registry}>
      <InstructionDialog
        environmentId={environmentId}
        threadId={driver}
        threadTitle="Checkout driver"
        onClose={() => {}}
        {...props}
      />
    </RegistryContext.Provider>,
  );

const button = (name: string) => page.getByRole("button", { name, exact: true });
const textbox = () => page.getByRole("textbox", { name: /^Text/ });
const shownText = () => document.body.querySelector("pre")?.textContent;
const textsOf = (selector: string) =>
  [...document.body.querySelectorAll(selector)].map((node) => node.textContent ?? "");

async function review(text?: string) {
  if (text !== undefined) {
    await button("Note").click();
    await textbox().fill(text);
  }
  await button("Review").click();
}

describe("the form", () => {
  it("is empty, with no history list, when the run has no instruction for the thread", async () => {
    using env = setup();
    await using _screen = await renderDialog(env);

    await expect.element(page.getByRole("textbox", { name: "Run" })).toHaveValue(slug);
    await expect.element(page.getByRole("textbox", { name: "Run" })).toHaveAttribute("readonly");
    await expect.element(textbox()).toHaveValue("");
    await expect.element(button("Review")).toBeEnabled();
    expect(page.getByText("Earlier instructions").query()).toBeNull();
    expect(page.getByRole("listitem").query()).toBeNull();
  });

  it("asks for the run when none was given", async () => {
    using env = setup();
    await using _screen = await renderDialog(env, {});

    await expect
      .element(page.getByRole("textbox", { name: "Run" }))
      .not.toHaveAttribute("readonly");
    await expect.element(button("Review")).toBeDisabled();
    await page.getByRole("textbox", { name: "Run" }).fill(slug);
    await expect.element(button("Review")).toBeEnabled();
  });

  it("needs text for a note and counts bytes against 4096", async () => {
    using env = setup();
    await using _screen = await renderDialog(env);

    await expect
      .element(page.getByText("0 of 4,096 bytes").or(page.getByText("0 of 4096 bytes")))
      .toBeVisible();
    await button("Note").click();
    await expect.element(button("Review")).toBeDisabled();
    await textbox().fill("é");
    await expect.element(page.getByText(/^2 of 4,?096 bytes$/)).toBeVisible();
    await expect.element(button("Review")).toBeEnabled();
  });

  it("lists the thread's earlier instructions for the run, newest first", async () => {
    using env = setup(
      list(
        entry(
          instruction({
            id: "ins-000000000001",
            kind: "hold",
            givenAt: "2026-12-12T08:00:00.000Z",
          }),
        ),
        entry(
          instruction({
            id: "ins-000000000002",
            kind: "note",
            text: "use the new client",
            givenAt: "2026-12-12T09:00:00.000Z",
          }),
          ack("ins-000000000002", "declined", "already on it"),
        ),
      ),
    );
    await using _screen = await renderDialog(env);

    await expect
      .poll(() => textsOf("li"))
      .toEqual([
        "Note · Declineduse the new clientalready on it",
        "Hold · Waiting for the driver to check it",
      ]);
    expect(state.subscriptions).toContainEqual({
      environmentId,
      input: { slug, threadId: driver },
    });
  });
});

describe("reviewing", () => {
  it("shows a pending state and a disabled Send instruction until the preview settles", async () => {
    using env = setup();
    const pending = deferred<unknown>();
    state.commands.previewInstruction = (input) => {
      env.previewCalls.push(input);
      return pending.promise;
    };
    await using _screen = await renderDialog(env);

    await review();

    await expect.element(page.getByText("Asking dispatch for the confirmation")).toBeVisible();
    await expect.element(button("Send instruction")).toBeDisabled();
    expect(page.getByText(confirm).query()).toBeNull();

    await act(() => pending.resolve(AsyncResult.success(preview)));

    await expect.element(page.getByText(confirm)).toBeVisible();
    await expect.element(button("Send instruction")).toBeEnabled();
  });

  it("shows the exact text, the thread, the run, the account and dp's confirmation", async () => {
    using env = setup();
    await using _screen = await renderDialog(env);
    const text = "  keep the old\n  endpoint alive \n";

    await review(text);

    await expect.element(page.getByText(confirm)).toBeVisible();
    expect(shownText()).toBe(text);
    await expect.poll(() => textsOf("dd")).toContain(`Checkout driver${driver}`);
    await expect.element(page.getByText(slug, { exact: true }).last()).toBeVisible();
    await expect.element(page.getByText("biruk on devbox")).toBeVisible();
    expect(env.previewCalls).toEqual([
      { environmentId, input: { slug, threadId: driver, kind: "note", text } },
    ]);
  });

  it("discards the preview when the person goes back to edit, and reviews again", async () => {
    using env = setup();
    await using _screen = await renderDialog(env);
    await review("first");
    await expect.element(button("Send instruction")).toBeEnabled();

    await button("Edit").click();

    await expect.element(textbox()).toHaveValue("first");
    expect(page.getByText(confirm).query()).toBeNull();
    expect(page.getByRole("button", { name: "Send instruction" }).query()).toBeNull();
    await textbox().fill("second");
    await button("Review").click();
    await expect.element(button("Send instruction")).toBeEnabled();
    expect(env.previewCalls).toHaveLength(2);
    expect(shownText()).toBe("second");
  });

  it("returns to the form with the reason when dp refuses the review", async () => {
    using env = setup();
    state.commands.previewInstruction = async () =>
      refusal("refused", "instruction_refused", "thread_not_driver");
    await using _screen = await renderDialog(env);

    await review();

    await expect
      .element(
        page.getByText(
          "That thread is not the driver of this run, so dispatch will not take instructions for it.",
        ),
      )
      .toBeVisible();
    await expect.element(button("Review")).toBeEnabled();
    expect(page.getByRole("button", { name: "Send instruction" }).query()).toBeNull();
  });

  it("lets the person retry when the preview could not be reached", async () => {
    using env = setup();
    state.commands.previewInstruction = async () => AsyncResult.fail(new Error("socket closed"));
    await using _screen = await renderDialog(env);

    await review();

    await expect
      .element(page.getByText("We could not reach dispatch to review this. Try again."))
      .toBeVisible();
    await expect.element(button("Review")).toBeEnabled();
  });

  it.each([
    ["dp-missing", "", ""],
    ["dp-incompatible", "unknown_command", ""],
  ] as const)(
    "says dispatch must be installed or updated when it is %s, and offers no send",
    async (reason, dpCode, dpReason) => {
      using env = setup();
      state.commands.previewInstruction = async () => refusal(reason, dpCode, dpReason);
      await using _screen = await renderDialog(env);

      await review();

      await expect
        .element(
          page
            .getByRole("alert")
            .getByText(
              "Dispatch needs to be installed or updated on devbox before it can take instructions.",
            ),
        )
        .toBeVisible();
      expect(page.getByRole("button", { name: "Review" }).query()).toBeNull();
      expect(page.getByRole("button", { name: "Send instruction" }).query()).toBeNull();
      expect(page.getByRole("textbox").query()).toBeNull();
    },
  );
});

describe("sending", () => {
  it("passes back the confirmation it showed and a request id minted for the dialog", async () => {
    using env = setup();
    await using _screen = await renderDialog(env);
    await review("watch the cache");

    await button("Send instruction").click();

    await expect.element(page.getByText("Instruction sent")).toBeVisible();
    expect(env.giveCalls).toHaveLength(1);
    expect(env.giveCalls[0]).toEqual({
      environmentId,
      input: {
        slug,
        threadId: driver,
        kind: "note",
        text: "watch the cache",
        requestId: expect.stringMatching(
          /^rq-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        ),
        confirm,
      },
    });
  });

  it("says the instruction changed and returns to editing when dp refuses the confirmation", async () => {
    using env = setup();
    state.commands.giveInstruction = async () =>
      refusal("refused", "operator_unconfirmed", "confirm_mismatch");
    await using _screen = await renderDialog(env);
    await review("x");

    await button("Send instruction").click();

    await expect
      .element(page.getByText("The instruction changed after you reviewed it. Review it again."))
      .toBeVisible();
    await expect.element(button("Review")).toBeEnabled();
    expect(page.getByRole("button", { name: "Send instruction" }).query()).toBeNull();
  });

  it("says it may have been recorded and retries with the same request id and confirmation", async () => {
    using env = setup();
    let attempts = 0;
    state.commands.giveInstruction = async (input) => {
      env.giveCalls.push(input as (typeof env.giveCalls)[number]);
      attempts += 1;
      return attempts === 1
        ? AsyncResult.fail(new Error("socket closed"))
        : AsyncResult.success(given(instruction({ id: "ins-0123456789ab" })));
    };
    await using _screen = await renderDialog(env);
    await review("x");

    await button("Send instruction").click();

    await expect
      .element(
        page.getByText(
          "We could not tell whether it was recorded. Sending again is safe; it will not be recorded twice.",
        ),
      )
      .toBeVisible();
    await button("Send again").click();

    await expect.element(page.getByText("Instruction sent")).toBeVisible();
    expect(env.giveCalls).toHaveLength(2);
    expect(env.giveCalls[1]).toEqual(env.giveCalls[0]);
    expect(env.giveCalls[1]?.input.confirm).toBe(confirm);
  });

  it("disables Send instruction and says it is sending while the give is in flight", async () => {
    using env = setup();
    const pending = deferred<unknown>();
    state.commands.giveInstruction = () => pending.promise;
    await using _screen = await renderDialog(env);
    await review("x");

    await button("Send instruction").click();

    await expect.element(page.getByText("Sending")).toBeVisible();
    await expect.element(button("Send instruction")).toBeDisabled();
    await act(() =>
      pending.resolve(AsyncResult.success(given(instruction({ id: "ins-0123456789ab" })))),
    );
    await expect.element(page.getByText("Instruction sent")).toBeVisible();
  });
});

describe("after it is recorded", () => {
  const row = instruction({ id: "ins-0123456789ab", kind: "hold", requestId: "rq-now" });

  async function sent(env: Env, delivery: DispatchInstructionGiveResult["delivery"] = "steered") {
    state.commands.giveInstruction = async (input) => {
      env.giveCalls.push(input as (typeof env.giveCalls)[number]);
      return AsyncResult.success(given(row, delivery));
    };
    const screen = await renderDialog(env);
    await review();
    await button("Send instruction").click();
    await expect.element(page.getByText("Instruction sent")).toBeVisible();
    return screen;
  }

  it("waits for the driver to check it", async () => {
    using env = setup();
    await using _screen = await sent(env);

    await expect
      .poll(() => textsOf("[role=status]"))
      .toContain("Hold · Waiting for the driver to check it");
    await expect.element(page.getByText("Delivered into the thread's running turn.")).toBeVisible();
    expect(page.getByRole("button", { name: "Deliver again" }).query()).toBeNull();
  });

  it("shows accepted once the driver accepts it", async () => {
    using env = setup();
    await using _screen = await sent(env);

    await act(() =>
      env.registry.set(
        env.listAtom,
        AsyncResult.success(list(entry(row, ack(row.id, "accepted", "")))),
      ),
    );

    await expect.element(page.getByRole("status")).toHaveTextContent("Hold · Accepted");
    expect(page.getByText("Waiting for the driver to check it").query()).toBeNull();
  });

  it("shows declined with the driver's note", async () => {
    using env = setup();
    await using _screen = await sent(env);

    await act(() =>
      env.registry.set(
        env.listAtom,
        AsyncResult.success(
          list(entry(row, ack(row.id, "declined", "mid-migration, cannot pause"))),
        ),
      ),
    );

    await expect
      .poll(() => textsOf("[role=status]"))
      .toContain("Hold · Declinedmid-migration, cannot pause");
  });

  it("does not list this instruction again under earlier ones", async () => {
    using env = setup(list(entry(instruction({ id: "ins-000000000001", kind: "resume" }))));
    await using _screen = await sent(env);
    await act(() =>
      env.registry.set(
        env.listAtom,
        AsyncResult.success(
          list(entry(instruction({ id: "ins-000000000001", kind: "resume" })), entry(row)),
        ),
      ),
    );

    await expect.poll(() => textsOf("li")).toEqual(["Resume · Waiting for the driver to check it"]);
  });

  it("says it was recorded but not delivered, and delivers again with the same request id", async () => {
    using env = setup();
    let attempts = 0;
    state.commands.giveInstruction = async (input) => {
      env.giveCalls.push(input as (typeof env.giveCalls)[number]);
      attempts += 1;
      return AsyncResult.success(
        attempts === 1
          ? given(row, "failed", "thread_missing")
          : { ...given(row, "started"), duplicate: true },
      );
    };
    await using _screen = await renderDialog(env);
    await review();
    await button("Send instruction").click();

    await expect.element(page.getByText("Recorded but not delivered")).toBeVisible();
    await expect.element(page.getByText("thread_missing")).toBeVisible();
    await button("Deliver again").click();

    await expect.element(page.getByText("Delivered to the thread.")).toBeVisible();
    expect(page.getByRole("button", { name: "Deliver again" }).query()).toBeNull();
    expect(env.giveCalls).toHaveLength(2);
    expect(env.giveCalls[1]).toEqual(env.giveCalls[0]);
  });

  it("keeps the recorded instruction in view when delivering again does not work", async () => {
    using env = setup();
    let attempts = 0;
    state.commands.giveInstruction = async () => {
      attempts += 1;
      return attempts === 1
        ? AsyncResult.success(given(row, "failed"))
        : AsyncResult.fail(new Error("socket closed"));
    };
    await using _screen = await renderDialog(env);
    await review();
    await button("Send instruction").click();
    await button("Deliver again").click();

    await expect
      .element(page.getByText("Delivering again did not work. You can try once more."))
      .toBeVisible();
    await expect.element(page.getByText("Recorded but not delivered")).toBeVisible();
    await expect.element(button("Deliver again")).toBeEnabled();
  });
});
