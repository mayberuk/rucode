import "~/index.css";

import type { ChiefCard } from "@t3tools/contracts/chief";

import { useRef, useState, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../../test/render";
import { QuestionList } from "./QuestionList";
import { QuestionStrip } from "./QuestionStrip";

const NOW = new Date(2026, 0, 2, 15, 0).getTime();
const SIX_PM = new Date(2026, 0, 2, 18, 0).toISOString();

const option = (key: string, label: string, means: string[] = []) => ({ key, label, means });

function card(fields: Partial<ChiefCard> = {}): ChiefCard {
  return {
    id: "tests",
    kind: "question",
    workspaceId: null,
    from: "Compare four models",
    short: "Rerun nine tests?",
    text: "Spend $17 to rerun nine tests?",
    why: "Nine of them ran with old settings.",
    options: [
      option("rerun", "Rerun them", ["run them again"]),
      option("leave", "Leave them out", ["leave them"]),
    ],
    otherwise: { optionKey: "leave", at: SIX_PM },
    askAgainAt: null,
    irreversible: false,
    refs: [],
    askedAt: new Date(2026, 0, 2, 13, 20).toISOString(),
    status: "open",
    laterUntil: null,
    answer: null,
    always: null,
    draft: null,
    ...fields,
  };
}

const irreversibleCard = card({
  id: "copies",
  text: "Delete the finished test copies?",
  options: [option("delete", "Delete them"), option("keep", "Keep them")],
  otherwise: null,
  askAgainAt: SIX_PM,
  irreversible: true,
});

const threeWayCard = card({
  id: "reviews",
  options: [
    option("full", "Review them in full"),
    option("risky", "Review only the risky files"),
    option("skip", "Skip them"),
  ],
  otherwise: { optionKey: "skip", at: SIX_PM },
});

type StripProps = ComponentProps<typeof QuestionStrip>;

function Strip(props: Partial<StripProps>) {
  const messageBox = useRef<HTMLTextAreaElement>(null);
  const [typed, setTyped] = useState("");
  return (
    <>
      <QuestionStrip
        card={card()}
        index={0}
        total={1}
        typed={typed}
        onAnswer={async () => {}}
        onLater={async () => {}}
        onOpenList={() => {}}
        onStep={() => {}}
        onFocusMessageBox={() => messageBox.current?.focus()}
        {...props}
      />
      <textarea
        ref={messageBox}
        aria-label="Message"
        value={typed}
        onChange={(event) => setTyped(event.target.value)}
      />
    </>
  );
}

function frozenClock() {
  vi.setSystemTime(NOW);
  return { [Symbol.dispose]: () => vi.useRealTimers() };
}

const settle = () => vi.setSystemTime(NOW + 500);

describe("QuestionStrip", () => {
  it("preselects nothing and marks only the automatic answer with its time", async () => {
    using _clock = frozenClock();
    await using screen = await render(<Strip />);
    const rerun = screen.getByRole("button", { name: "Rerun them" });
    const leave = screen.getByRole("button", { name: "Leave them out by itself, 6:00 PM" });
    await expect.element(rerun).toHaveAttribute("aria-pressed", "false");
    await expect.element(leave).toHaveAttribute("aria-pressed", "false");
    expect(leave.element().querySelectorAll("svg.lucide-clock")).toHaveLength(1);
    expect(rerun.element().querySelectorAll("svg.lucide-clock")).toHaveLength(0);
  });

  it.each([1280, 390])("opens the list above the strip at %i px", async (width) => {
    const original = { width: innerWidth, height: innerHeight };
    await page.viewport(width, 844);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(original.width, original.height),
    };
    const question = card({ text: "Should I rerun the checks for " + "checkout".repeat(12) + "?" });

    function QuestionStack() {
      const [listOpen, setListOpen] = useState(false);
      return (
        <>
          {listOpen ? (
            <QuestionList
              current={[question, threeWayCard]}
              later={[]}
              comingUp={[]}
              onPick={() => setListOpen(false)}
              onBringBack={() => {}}
              onClose={() => setListOpen(false)}
            />
          ) : null}
          <Strip card={question} total={2} onOpenList={() => setListOpen(true)} />
        </>
      );
    }

    await using screen = await render(<QuestionStack />);
    const list = screen.getByRole("dialog", { name: "All questions" });
    await expect.element(list).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "1 of 2" }).click();
    await expect.element(list).toBeVisible();
    const strip = screen.getByRole("group", { name: question.text }).element();
    expect(list.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
      strip.getBoundingClientRect().top,
    );
    expect(strip.scrollWidth).toBe(strip.clientWidth);
  });

  it.each([
    { typed: "run them again", lit: "Rerun them" },
    { typed: "Leave them.", lit: "Leave them out" },
    { typed: "2", lit: "Leave them out" },
    { typed: "you decide", lit: "You decide" },
    { typed: "run them", lit: null },
    { typed: "leave them out tomorrow", lit: null },
  ])("lights $lit while the message box holds $typed", async ({ typed, lit }) => {
    const onAnswer = vi.fn(async () => {});
    await using screen = await render(<Strip onAnswer={onAnswer} />);
    await userEvent.type(screen.getByRole("textbox", { name: "Message" }), typed);

    for (const name of ["Rerun them", "Leave them out", "You decide"]) {
      await expect
        .element(screen.getByRole("button", { name: new RegExp(`^${name}`) }))
        .toHaveAttribute("aria-pressed", String(name === lit));
    }
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("ignores a press until the question has been there for 500 ms", async () => {
    using _clock = frozenClock();
    const onAnswer = vi.fn(async () => {});
    await using screen = await render(<Strip onAnswer={onAnswer} />);

    const rerun = screen.getByRole("button", { name: "Rerun them" });
    vi.setSystemTime(NOW + 499);
    await rerun.click();
    await screen.getByRole("button", { name: "You decide" }).click();
    expect(onAnswer).not.toHaveBeenCalled();

    settle();
    await rerun.click();
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ kind: "option", optionKey: "rerun" });
    await expect.element(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
  });

  it("starts the 500 ms again when another question takes its place", async () => {
    using _clock = frozenClock();
    const onAnswer = vi.fn(async () => {});
    await using screen = await render(<Strip onAnswer={onAnswer} />);
    vi.setSystemTime(NOW + 5000);

    await screen.rerender(<Strip card={card({ id: "next" })} onAnswer={onAnswer} />);
    await screen.getByRole("button", { name: "Rerun them" }).click();

    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("shows a press at once and brings the question back when it is not sent", async () => {
    using _clock = frozenClock();
    const sending = Promise.withResolvers<void>();
    const onAnswer = vi.fn(async () => {}).mockReturnValueOnce(sending.promise);
    await using screen = await render(<Strip onAnswer={onAnswer} />);
    settle();

    await screen.getByRole("button", { name: "Rerun them" }).click();
    await expect.element(screen.getByRole("status")).toHaveTextContent("Rerun them");
    const leave = screen.getByRole("button", { name: /^Leave them out/ });
    await expect.element(leave).not.toBeInTheDocument();

    sending.reject(new Error("offline"));
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Not sent");
    await expect.element(leave).toBeVisible();

    await screen.getByRole("button", { name: "Try again" }).click();
    expect(onAnswer).toHaveBeenCalledTimes(2);
    expect(onAnswer).toHaveBeenLastCalledWith({ kind: "option", optionKey: "rerun" });
    await expect.element(screen.getByText("Not sent")).not.toBeInTheDocument();
  });

  it("has no automatic answer on an irreversible question and takes two presses", async () => {
    using _clock = frozenClock();
    const onAnswer = vi.fn(async () => {});
    await using screen = await render(<Strip card={irreversibleCard} onAnswer={onAnswer} />);
    settle();

    expect(screen.getByRole("group").element().querySelectorAll("svg.lucide-clock")).toHaveLength(
      0,
    );
    await userEvent.dblClick(screen.getByRole("button", { name: "Delete them" }));
    expect(onAnswer).not.toHaveBeenCalled();

    await screen.getByRole("button", { name: "Confirm: Delete them" }).click();
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ kind: "option", optionKey: "delete" });
  });

  it("shows what each choice leads to before the first press on an irreversible question", async () => {
    const options = [
      option("move", "Move them tonight", ["The booking page closes for about 20 minutes."]),
      option("wait", "Not tonight", ["Not tonight"]),
    ];
    await using screen = await render(<Strip card={{ ...irreversibleCard, options }} />);

    const move = screen.getByRole("button", { name: "Move them tonight" });
    await expect
      .element(move)
      .toHaveAccessibleDescription("The booking page closes for about 20 minutes.");
    await expect
      .element(screen.getByText("The booking page closes for about 20 minutes."))
      .toBeVisible();
    expect(screen.getByText("Not tonight").elements()).toHaveLength(1);
  });

  it("shows what a row leads to beside the time it is chosen by itself", async () => {
    using _clock = frozenClock();
    const options = [
      option("full", "Review them in full", ["Takes about a day."]),
      ...threeWayCard.options.slice(1, 2),
      option("skip", "Skip them", ["They go out unread."]),
    ];
    await using screen = await render(<Strip card={{ ...threeWayCard, options }} />);

    await expect
      .element(screen.getByRole("button", { name: /^Review them in full/ }))
      .toHaveAccessibleName("Review them in full Takes about a day. 1");
    await expect
      .element(screen.getByRole("button", { name: /^Skip them/ }))
      .toHaveAccessibleName("Skip them By itself: 6:00 PM · They go out unread. 3");
  });

  it("answers with a number key, but not one typed in the message box", async () => {
    using _clock = frozenClock();
    const onAnswer = vi.fn(async () => {});
    await using screen = await render(<Strip onAnswer={onAnswer} />);
    settle();
    const messageBox = screen.getByRole("textbox", { name: "Message" });

    await messageBox.click();
    await userEvent.keyboard("2");
    expect(onAnswer).not.toHaveBeenCalled();
    await expect.element(messageBox).toHaveValue("2");

    (document.activeElement as HTMLElement).blur();
    await userEvent.keyboard("2");
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ kind: "option", optionKey: "leave" });
    await expect.element(messageBox).toHaveFocus();
  });

  it("chooses a row with a number key and sends it with Enter", async () => {
    using _clock = frozenClock();
    const onAnswer = vi.fn(async () => {});
    await using screen = await render(<Strip card={threeWayCard} onAnswer={onAnswer} />);
    settle();
    const send = screen.getByRole("button", { name: "Answer", exact: true });
    await expect.element(send).toBeDisabled();
    const skip = screen.getByRole("button", { name: /Skip them/ });
    await expect.element(skip).toHaveAttribute("aria-pressed", "false");
    await expect.element(skip).toHaveAccessibleName("Skip them By itself: 6:00 PM 3");
    expect(skip.element().querySelectorAll("svg.lucide-clock")).toHaveLength(1);
    const full = screen.getByRole("button", { name: /^Review them in full/ });
    const messageBox = screen.getByRole("textbox", { name: "Message" });
    await userEvent.type(messageBox, "Review them in full");
    await expect.element(full).toHaveAttribute("aria-pressed", "true");
    (messageBox.element() as HTMLTextAreaElement).blur();

    await userEvent.keyboard("3");
    await expect.element(skip).toHaveAttribute("aria-pressed", "true");
    await expect.element(full).toHaveAttribute("aria-pressed", "false");
    await expect.element(send).toHaveFocus();

    await userEvent.keyboard("{Enter}");
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ kind: "option", optionKey: "skip" });
  });

  it("steps between questions with the arrow keys and leaves with Escape", async () => {
    const onStep = vi.fn();
    await using screen = await render(<Strip total={2} onStep={onStep} />);
    (screen.getByRole("button", { name: "Rerun them" }).element() as HTMLElement).focus();

    await userEvent.keyboard("{ArrowRight}");
    await userEvent.keyboard("{ArrowLeft}");
    expect(onStep.mock.calls).toEqual([[1], [-1]]);

    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
  });

  it("puts the question off and returns to the message box", async () => {
    using _clock = frozenClock();
    const onLater = vi.fn<(until: string) => Promise<void>>(async () => {});
    await using screen = await render(<Strip onLater={onLater} />);

    await screen.getByRole("button", { name: "Later" }).click();
    await page.getByRole("menuitem", { name: /In an hour/ }).click();

    expect(onLater).toHaveBeenCalledExactlyOnceWith(new Date(2026, 0, 2, 16).toISOString());
    await expect.element(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
  });

  it("retries the same time when putting the question off fails", async () => {
    using _clock = frozenClock();
    const until = new Date(2026, 0, 2, 18).toISOString();
    const onLater = vi
      .fn<(until: string) => Promise<void>>(async () => {})
      .mockRejectedValueOnce(new Error("offline"));
    await using screen = await render(<Strip onLater={onLater} />);

    await screen.getByRole("button", { name: "Later" }).click();
    await page.getByRole("menuitem", { name: /^This evening/ }).click();
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Not sent");
    await screen.getByRole("button", { name: "Try again" }).click();

    expect(onLater.mock.calls).toEqual([[until], [until]]);
  });

  it("puts the question off to 8 AM on a picked date", async () => {
    using _clock = frozenClock();
    const onLater = vi.fn<(until: string) => Promise<void>>(async () => {});
    await using screen = await render(<Strip onLater={onLater} />);

    await screen.getByRole("button", { name: "Later" }).click();
    await page.getByRole("menuitem", { name: "Pick a date" }).click();
    const picker = page.getByRole("dialog", { name: "Pick a date" });
    await expect.element(picker.getByRole("button", { name: /January 2, 2026/ })).toBeDisabled();
    await picker.getByRole("button", { name: /January 5, 2026/ }).click();

    expect(onLater).toHaveBeenCalledExactlyOnceWith(new Date(2026, 0, 5, 8).toISOString());
    await expect.element(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
  });

  describe("right after a press", () => {
    it("types nothing into the message box while the answering number key is held", async () => {
      using _clock = frozenClock();
      const onAnswer = vi.fn(async () => {});
      await using screen = await render(<Strip onAnswer={onAnswer} />);
      settle();
      const messageBox = screen.getByRole("textbox", { name: "Message" });

      await userEvent.keyboard("{2>4/}");
      await expect.element(messageBox).toHaveFocus();
      expect(onAnswer).toHaveBeenCalledOnce();
      await expect.element(messageBox).toHaveValue("");

      await userEvent.keyboard("2");
      await expect.element(messageBox).toHaveValue("2");
    });

    it("shows the question being put off until Later is sent", async () => {
      using _clock = frozenClock();
      const sending = Promise.withResolvers<void>();
      await using screen = await render(<Strip onLater={() => sending.promise} />);

      await screen.getByRole("button", { name: "Later" }).click();
      await page.getByRole("menuitem", { name: /In an hour/ }).click();

      await expect.element(screen.getByRole("status")).toHaveTextContent("Later · 4:00 PM");
      const rerun = screen.getByRole("button", { name: "Rerun them" });
      await expect.element(rerun).not.toBeInTheDocument();
      await expect.element(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();

      sending.reject(new Error("offline"));
      await expect.element(screen.getByRole("alert")).toHaveTextContent("Not sent");
      await expect.element(rerun).toBeVisible();
    });
  });
});
