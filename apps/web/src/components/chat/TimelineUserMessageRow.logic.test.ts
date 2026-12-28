import { describe, expect, it } from "vite-plus/test";

import { serverMessageText } from "./TimelineUserMessageRow.logic";

describe("serverMessageText", () => {
  const question = {
    ref: { kind: "coordinator-call", environmentId: "desk-77aa", id: "call_ship" },
    from: "Coordinator",
    text: "Ship today?",
    why: "Reviews are open.",
    options: [{ key: "ship", label: "Ship", means: ["Release it"] }],
    irreversible: false,
  };

  it("says a forwarded question as a sentence", () => {
    expect(serverMessageText(JSON.stringify(question))).toBe(
      "A question from Coordinator: Ship today?",
    );
  });

  it("leaves out the ids at the end", () => {
    expect(
      serverMessageText(
        "The new release\nIt works\n\n[chief-card]: <77aa>\n[chief-ref-1]: <thread desk 1>",
      ),
    ).toBe("The new release\nIt works");
  });

  it.each([
    JSON.stringify({ from: "Coordinator", text: "Ship today?" }),
    `Look at this: ${JSON.stringify(question)}`,
    "These need your attention:\n- Desk: Reminder due: Verify import",
    "Read this\n\n[docs]: <https://example.com>",
  ])("keeps %s as it is", (text) => {
    expect(serverMessageText(text)).toBe(text);
  });
});
