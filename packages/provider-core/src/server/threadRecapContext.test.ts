import { describe, expect, it } from "vite-plus/test";

import { formatThreadRecapContext } from "./threadRecapContext.ts";

describe("formatThreadRecapContext", () => {
  it("labels messages by role and authorship", () => {
    const result = formatThreadRecapContext([
      { id: "1", role: "user", text: "Add a recap" },
      { id: "2", role: "assistant", createdBy: "agent", text: "Where should it appear?" },
      { id: "3", role: "user", createdBy: "user", text: "Show it above the composer" },
      { id: "4", role: "user", createdBy: "agent", text: "Check the mobile layout" },
      { id: "5", role: "user", createdBy: "system", text: "Run the scheduled review" },
    ]);

    expect(result).toEqual({
      context: [
        "USER:\nAdd a recap",
        "ASSISTANT (LATEST REPLY):\nWhere should it appear?",
        "USER:\nShow it above the composer",
        "ANOTHER AGENT:\nCheck the mobile layout",
        "ANOTHER AGENT:\nRun the scheduled review",
      ].join("\n\n"),
      includedMessageCount: 5,
      totalMessageCount: 5,
      newestMessageId: "5",
    });
  });

  it("keeps the first user message and the newest 39 messages in a long thread", () => {
    const messages = Array.from(
      { length: 212 },
      (_, index) =>
        ({
          id: String(index + 1),
          role: index % 2 === 0 ? "assistant" : "user",
          text: `Message #${index + 1}`,
        }) as const,
    );

    const result = formatThreadRecapContext(messages);

    expect(result).toMatchObject({
      includedMessageCount: 40,
      totalMessageCount: 212,
      newestMessageId: "212",
    });
    expect(result.context).toContain(
      "USER:\nMessage #2\n\n[171 earlier messages skipped]\n\nUSER:\nMessage #174",
    );
    expect(result.context.match(/^Message #\d+$/gm)).toEqual([
      "Message #2",
      ...Array.from({ length: 39 }, (_, index) => `Message #${174 + index}`),
    ]);
  });

  it("keeps all 40 recent messages when they already include the first user message", () => {
    const messages = Array.from({ length: 41 }, (_, index) => ({
      id: String(index + 1),
      role: index === 2 ? ("user" as const) : ("assistant" as const),
      text: `Message #${index + 1}`,
    }));

    const result = formatThreadRecapContext(messages);

    expect(result).toMatchObject({
      includedMessageCount: 40,
      totalMessageCount: 41,
      newestMessageId: "41",
    });
    expect(result.context).toMatch(/^\[1 earlier messages skipped\]\n\nASSISTANT:\nMessage #2\n/);
    expect(result.context.match(/^Message #\d+$/gm)).toEqual(
      Array.from({ length: 40 }, (_, index) => `Message #${index + 2}`),
    );
  });

  const agentMessage = {
    id: "agent",
    role: "user",
    createdBy: "agent",
    text: "Review the mobile layout",
  } as const;

  it.each([
    {
      name: "the first person message when an agent wrote the opening message",
      openingMessages: [
        agentMessage,
        { id: "person", role: "user", createdBy: "user", text: "Add a recap" },
      ],
      pinned: "[1 earlier messages skipped]\n\nUSER:\nAdd a recap",
      skippedReplies: 2,
    },
    {
      name: "the first user-role message when there are no person messages",
      openingMessages: [agentMessage],
      pinned: "ANOTHER AGENT:\nReview the mobile layout",
      skippedReplies: 2,
    },
    {
      name: "the first and latest person messages",
      openingMessages: [
        { id: "first", role: "user", createdBy: "user", text: "Add a recap" },
        { id: "latest", role: "user", createdBy: "user", text: "Show it above the composer" },
      ],
      pinned: "USER:\nAdd a recap\n\nUSER:\nShow it above the composer",
      skippedReplies: 3,
    },
  ] as const)("pins $name", ({ openingMessages, pinned, skippedReplies }) => {
    const result = formatThreadRecapContext([
      ...openingMessages,
      ...Array.from({ length: 41 }, (_, index) => ({
        id: String(index),
        role: "assistant" as const,
        text: `Reply ${index}`,
      })),
    ]);

    expect(result).toEqual({
      context: [
        pinned,
        `[${skippedReplies} earlier messages skipped]`,
        ...Array.from(
          { length: 40 - skippedReplies },
          (_, index) => `ASSISTANT:\nReply ${index + skippedReplies}`,
        ),
        "ASSISTANT (LATEST REPLY):\nReply 40",
      ].join("\n\n"),
      includedMessageCount: 40,
      totalMessageCount: 41 + openingMessages.length,
      newestMessageId: "40",
    });
  });

  it.each([
    { role: "user", length: 10_000 },
    { role: "assistant", length: 2_001 },
  ] as const)("clips a $length-character $role message to 2,000 characters", ({ role, length }) => {
    const { context } = formatThreadRecapContext([{ id: "1", role, text: "x".repeat(length) }]);

    const header = role === "assistant" ? "ASSISTANT (LATEST REPLY):\n" : "USER:\n";
    expect(context.startsWith(`${header}x`)).toBe(true);
    const body = context.slice(header.length);
    expect(body).toContain("[Content truncated]");
    expect(body).toHaveLength(2_000);
  });

  it("keeps the first user and newest messages within the 24,000-character context budget", () => {
    const { context } = formatThreadRecapContext([
      { id: "start", role: "user", text: "Start the recap" },
      ...Array.from({ length: 13 }, (_, index) => ({
        id: String(index + 1),
        role: "assistant" as const,
        text: "x".repeat(1_900),
      })),
      { id: "latest", role: "assistant", text: "Newest reply" },
    ]);

    expect(context.length).toBeLessThanOrEqual(24_000);
    expect(context).toMatch(/^USER:\nStart the recap\n\n/);
    expect(context).toMatch(/\n\nASSISTANT \(LATEST REPLY\):\nNewest reply$/);
  });

  it("excludes system and reasoning messages from the context and both counts", () => {
    const result = formatThreadRecapContext([
      { id: "1", role: "system", text: "System instructions" },
      { id: "2", role: "user", text: "Add a recap" },
      { id: "3", role: "assistant", text: "Where should it appear?" },
      { id: "4", role: "reasoning", text: "Internal reasoning" },
    ]);

    expect(result).toMatchObject({
      includedMessageCount: 2,
      totalMessageCount: 2,
      newestMessageId: "3",
    });
    expect(result.context).not.toContain("System instructions");
    expect(result.context).not.toContain("Internal reasoning");
  });

  it("excludes whitespace-only messages from the context and both counts", () => {
    expect(
      formatThreadRecapContext([
        { id: "1", role: "user", text: " \t" },
        { id: "2", role: "user", text: "Add a recap" },
        { id: "3", role: "assistant", text: "\n  " },
      ]),
    ).toEqual({
      context: "USER:\nAdd a recap",
      includedMessageCount: 1,
      totalMessageCount: 1,
      newestMessageId: "2",
    });
  });

  it("returns empty context and zero counts for an empty thread", () => {
    expect(formatThreadRecapContext([])).toEqual({
      context: "",
      includedMessageCount: 0,
      totalMessageCount: 0,
      newestMessageId: null,
    });
  });
});
