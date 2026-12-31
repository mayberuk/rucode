import "~/index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChiefCard, ChiefFinished } from "@t3tools/contracts/chief";
import type { ReadyToTryItem } from "@t3tools/contracts/questionInbox";

import { useRef, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../../test/render";

import { AnsweredLine } from "./AnsweredLine";
import { DraftMessage } from "./DraftMessage";
import { FinishedFold } from "./FinishedFold";
import { HandedOnLines } from "./HandedOnLines";
import { QuestionList } from "./QuestionList";
import { ReadyCard } from "./ReadyCard";

const NOW = new Date(2026, 0, 2, 15, 0).getTime();
const at = (hour: number, minute = 0) => new Date(2026, 0, 2, hour, minute).toISOString();

function frozenClock() {
  vi.setSystemTime(NOW);
  return { [Symbol.dispose]: () => vi.useRealTimers() };
}

function card(id: string, fields: Partial<ChiefCard> = {}): ChiefCard {
  return {
    id,
    kind: "question",
    workspaceId: "work",
    from: "Redesign the extension",
    short: `Short question ${id}`,
    text: "Who turns on the spending limit?",
    why: "The pilot can't start without it.",
    options: [
      { key: "me", label: "I will", means: [] },
      { key: "rishi", label: "Rishi can", means: [] },
    ],
    otherwise: null,
    askAgainAt: at(20),
    irreversible: false,
    refs: [],
    askedAt: at(9, 3),
    status: "open",
    laterUntil: null,
    answer: null,
    always: null,
    draft: null,
    ...fields,
  };
}

async function phoneWidth() {
  const { innerWidth, innerHeight } = window;
  await page.viewport(390, 844);
  return { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
}

type ListProps = ComponentProps<typeof QuestionList>;

function List(props: Partial<ListProps>) {
  const messageBox = useRef<HTMLTextAreaElement>(null);
  return (
    <>
      <QuestionList
        current={[card("first"), card("second", { workspaceId: "home", askedAt: at(11, 15) })]}
        later={[card("put-off", { status: "later", laterUntil: at(18) })]}
        comingUp={[]}
        onPick={() => {}}
        onBringBack={() => {}}
        onClose={() => {}}
        workspaces={[
          { id: "work", name: "Work", icon: "briefcase", iconColor: "blue" },
          { id: "home", name: "Personal", icon: "house", iconColor: "violet" },
        ]}
        onFocusMessageBox={() => messageBox.current?.focus()}
        {...props}
      />
      <textarea ref={messageBox} aria-label="Message" />
    </>
  );
}

describe("QuestionList", () => {
  it("lists every open and put-off question with its workspace and time", async () => {
    using _clock = frozenClock();
    await using screen = await render(<List />);
    const rows = screen.getByRole("listitem");

    await expect.poll(() => rows.elements().length).toBe(3);
    const expected = [
      ["Short question first", "Work", "9:03 AM"],
      ["Short question second", "Personal", "11:15 AM"],
      ["Short question put-off", "Work", "6:00 PM"],
    ] as const;
    for (const [index, [question, workspace, time]] of expected.entries()) {
      const row = rows.nth(index);
      await expect.element(row.getByText(question, { exact: true })).toBeVisible();
      await expect.element(row.getByText(workspace, { exact: true })).toBeVisible();
      await expect.element(row.getByText(time, { exact: true })).toBeVisible();
    }
  });

  it("gives a put-off question's title most of a phone's width", async () => {
    using _clock = frozenClock();
    await using _phone = await phoneWidth();
    const title = "Print the winter timetable, or only show it online?";
    await using screen = await render(
      <List later={[card("put-off", { short: title, status: "later", laterUntil: at(31) })]} />,
    );

    const width = screen.getByText(title).element().getBoundingClientRect().width;

    expect(width).toBeGreaterThan(window.innerWidth * 0.6);
  });

  it("moves with the arrow keys, picks with Enter and returns to the message box", async () => {
    const onPick = vi.fn();
    const onClose = vi.fn();
    await using screen = await render(<List onPick={onPick} onClose={onClose} />);
    await expect
      .element(screen.getByRole("button", { name: /Short question first/ }))
      .toHaveFocus();

    await userEvent.keyboard("{ArrowDown}");
    await userEvent.keyboard("{Enter}");

    expect(onPick).toHaveBeenCalledExactlyOnceWith("second");
    expect(onClose).toHaveBeenCalled();
    await expect.element(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
  });

  it("closes with Escape", async () => {
    const onClose = vi.fn();
    await using screen = await render(<List onClose={onClose} />);
    await expect
      .element(screen.getByRole("button", { name: /Short question first/ }))
      .toHaveFocus();

    await userEvent.keyboard("{Escape}");

    expect(onClose).toHaveBeenCalledOnce();
    await expect.element(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
  });

  it("brings a put-off question back", async () => {
    const onBringBack = vi.fn();
    await using screen = await render(<List onBringBack={onBringBack} />);

    await screen.getByRole("button", { name: "Bring back: Short question put-off" }).click();

    expect(onBringBack).toHaveBeenCalledExactlyOnceWith("put-off");
    await expect.element(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
  });
});

describe("AnsweredLine", () => {
  const answered = card("limit", {
    status: "answered",
    answer: { by: "person", kind: "option", optionKey: "me", text: null, at: at(10) },
  });

  it("asks the caller to reopen the card", async () => {
    const onChange = vi.fn();
    await using screen = await render(<AnsweredLine card={answered} onChange={onChange} />);

    await expect.element(screen.getByText("I will")).toBeVisible();
    await screen.getByRole("button", { name: "Change answer" }).click();

    expect(onChange).toHaveBeenCalledExactlyOnceWith("limit");
  });

  it("offers no change for an irreversible answer", async () => {
    await using screen = await render(
      <AnsweredLine card={{ ...answered, irreversible: true }} onChange={() => {}} />,
    );

    await expect.element(screen.getByText("I will")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Change answer" }))
      .not.toBeInTheDocument();
  });

  it("says when Chief decided", async () => {
    await using screen = await render(
      <AnsweredLine
        card={{
          ...answered,
          answer: { by: "chief", kind: "you-decide", optionKey: "rishi", text: null, at: at(10) },
        }}
        onChange={() => {}}
      />,
    );

    await expect.element(screen.getByText("Chief decided")).toBeVisible();
    await expect.element(screen.getByText("Rishi can")).toBeVisible();
  });
});

describe("DraftMessage", () => {
  const message = card("to-rishi", {
    kind: "message",
    options: [],
    askAgainAt: null,
    draft: { to: "Rishi", text: "Could you turn on the spending limit?" },
  });

  it("shows the message and sends or changes it only when asked", async () => {
    const onSend = vi.fn(async () => {});
    const onChange = vi.fn();
    await using screen = await render(
      <DraftMessage card={message} onSend={onSend} onChange={onChange} />,
    );
    await expect.element(screen.getByText("Could you turn on the spending limit?")).toBeVisible();
    expect(onSend).not.toHaveBeenCalled();

    await screen.getByRole("button", { name: "Change it" }).click();
    expect(onChange).toHaveBeenCalledOnce();

    await screen.getByRole("button", { name: "Send" }).click();
    expect(onSend).toHaveBeenCalledOnce();
    await expect.element(screen.getByRole("status")).toHaveTextContent("Approved to send to Rishi");
  });

  it("offers to try again when the message is not sent", async () => {
    const onSend = vi.fn(async () => {}).mockRejectedValueOnce(new Error("offline"));
    await using screen = await render(
      <DraftMessage card={message} onSend={onSend} onChange={() => {}} />,
    );

    await screen.getByRole("button", { name: "Send" }).click();
    await expect.element(screen.getByText("Not sent")).toBeVisible();
    await screen.getByRole("button", { name: "Try again" }).click();

    expect(onSend).toHaveBeenCalledTimes(2);
    await expect.element(screen.getByRole("status")).toHaveTextContent("Approved to send to Rishi");
  });
});

const PICTURE =
  "data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==";

const ready: ReadyToTryItem = {
  threadId: ThreadId.make("notes"),
  threadTitle: "Notes",
  source: "report",
  failed: false,
  what: "Notes can be edited",
  firstStep: "Open a note and change a word",
  how: "Open a note, change a word and close it. In a long chat, use Continue in a fresh chat.",
  link: null,
  picture: PICTURE,
  installedOn: [],
  reportedAt: at(12),
  doneAt: null,
  agedOutAt: null,
  settled: false,
};

describe("ReadyCard", () => {
  it("shows the picture and one step to try, and takes Open and It works", async () => {
    const onOpen = vi.fn();
    const onAnswer = vi.fn(async () => {});
    await using screen = await render(
      <ReadyCard item={ready} onOpen={onOpen} onAnswer={onAnswer} />,
    );
    await expect.element(screen.getByRole("img")).toHaveAttribute("src", PICTURE);
    await expect.element(screen.getByText("Open a note and change a word")).toBeVisible();
    await expect.element(screen.getByText(/long chat/)).not.toBeInTheDocument();

    await screen.getByRole("button", { name: "Open" }).click();
    await screen.getByRole("button", { name: "It works" }).click();

    expect(onOpen).toHaveBeenCalledOnce();
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("takes no room for a picture it does not have", async () => {
    const { picture: _picture, ...withoutPicture } = ready;
    await using screen = await render(
      <ReadyCard item={withoutPicture} onOpen={() => {}} onAnswer={async () => {}} />,
    );

    await expect.element(screen.getByText("No picture")).not.toBeInTheDocument();
    await expect.element(screen.getByRole("img")).not.toBeInTheDocument();
  });

  it("retries the feedback text when the verdict fails to send", async () => {
    const onAnswer = vi
      .fn<(works: boolean, text?: string) => Promise<void>>(async () => {})
      .mockRejectedValueOnce(new Error("offline"));
    await using screen = await render(
      <ReadyCard item={ready} onOpen={() => {}} onAnswer={onAnswer} />,
    );
    await screen.getByRole("button", { name: "Not quite" }).click();
    await userEvent.type(
      screen.getByRole("textbox", { name: "What went wrong?" }),
      "The title is lost{Enter}",
    );
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Not sent");
    await screen.getByRole("button", { name: "Try again" }).click();

    expect(onAnswer.mock.calls).toEqual([
      [false, "The title is lost"],
      [false, "The title is lost"],
    ]);
    await expect.element(screen.getByRole("status")).toHaveTextContent("Not quite");
  });

  it("asks what went wrong on Not quite, and Escape goes back", async () => {
    const onAnswer = vi.fn(async () => {});
    await using screen = await render(
      <ReadyCard item={ready} onOpen={() => {}} onAnswer={onAnswer} />,
    );
    const notQuite = screen.getByRole("button", { name: "Not quite" });

    await notQuite.click();
    await expect.element(screen.getByRole("textbox", { name: "What went wrong?" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(notQuite).toHaveFocus();

    await notQuite.click();
    await userEvent.keyboard("The title is lost{Enter}");
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith(false, "The title is lost");
  });
});

describe("HandedOnLines", () => {
  it("keeps a short status on one line on a phone", async () => {
    await using _phone = await phoneWidth();
    const rows = [
      {
        key: "seats",
        title: "Hold seats on the group booking calendar while the customer pays for them",
        now: "Running",
        ended: false,
      },
    ];
    await using screen = await render(<HandedOnLines rows={rows} onOpen={() => {}} />);

    const status = screen.getByText("Running").element();

    expect(status.getBoundingClientRect().height).toBeLessThan(
      2 * Number.parseFloat(getComputedStyle(status).lineHeight),
    );
  });

  it("shows work with its bar until it ends", async () => {
    const onOpen = vi.fn();
    const rows = [
      {
        key: "builds",
        title: "Fix idle builds",
        now: "Finding the cause",
        ended: false,
        bar: <span data-testid="bar" />,
      },
      { key: "labels", title: "Fix Android labels", now: "Merged", ended: false },
    ];
    await using screen = await render(<HandedOnLines rows={rows} onOpen={onOpen} />);

    await screen.getByRole("button", { name: /Fix idle builds/ }).click();
    expect(onOpen).toHaveBeenCalledExactlyOnceWith("builds");
    await expect.element(screen.getByTestId("bar")).toBeInTheDocument();

    await screen.rerender(
      <HandedOnLines rows={[rows[0]!, { ...rows[1]!, ended: true }]} onOpen={onOpen} />,
    );
    await expect.element(screen.getByText("Fix idle builds")).toBeVisible();
    await expect.element(screen.getByText("Fix Android labels")).not.toBeInTheDocument();
  });
});

describe("FinishedFold", () => {
  const finished = (id: string, hour: number): ChiefFinished => ({
    id,
    at: at(hour),
    title: `Finished ${id}`,
    environmentId: EnvironmentId.make("devbox"),
    threadId: ThreadId.make(id),
  });

  it("folds finished work into one line that opens in place", async () => {
    using _clock = frozenClock();
    await using screen = await render(
      <FinishedFold
        since={at(9)}
        days={[
          {
            day: "2026-01-02",
            items: [finished("one", 10), finished("two", 11), finished("three", 12)],
          },
        ]}
      />,
    );
    const line = screen.getByRole("button", { name: "3 things finished since 9:00 AM" });
    await expect.element(line).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByText("Finished one")).not.toBeInTheDocument();

    await line.click();

    await expect.element(line).toHaveAttribute("aria-expanded", "true");
    expect(
      screen
        .getByRole("listitem")
        .elements()
        .map((row) => row.textContent),
    ).toEqual(["10:00 AMFinished one", "11:00 AMFinished two", "12:00 PMFinished three"]);
  });
});
