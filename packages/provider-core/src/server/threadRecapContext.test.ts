import { describe, expect, it } from "vite-plus/test";

import { formatThreadRecapContext } from "./threadRecapContext.ts";

describe("formatThreadRecapContext", () => {
  it("includes all three messages in a short thread", () => {
    const result = formatThreadRecapContext([
      { id: "1", role: "user", text: "Add a recap" },
      { id: "2", role: "assistant", text: "Where should it appear?" },
      { id: "3", role: "user", text: "Show it above the composer" },
    ]);

    expect(result).toMatchObject({
      includedMessageCount: 3,
      totalMessageCount: 3,
      newestMessageId: "3",
    });
    expect(result.context).toContain("USER:\nAdd a recap");
    expect(result.context).toContain("ASSISTANT:\nWhere should it appear?");
    expect(result.context).toContain("USER:\nShow it above the composer");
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
    expect(result.context).toContain("[171 earlier messages skipped]");
    expect(result.context.match(/^Message #\d+$/gm)).toEqual([
      "Message #2",
      ...Array.from({ length: 39 }, (_, index) => `Message #${174 + index}`),
    ]);
  });

  it("clips a 10,000-character message to at most 2,000 characters", () => {
    const { context } = formatThreadRecapContext([
      { id: "1", role: "user", text: "x".repeat(10_000) },
    ]);

    expect(context).toMatch(/^USER:\nx/);
    expect(context.slice("USER:\n".length).length).toBeLessThanOrEqual(2_000);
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

  it("returns empty context and zero counts for an empty thread", () => {
    expect(formatThreadRecapContext([])).toEqual({
      context: "",
      includedMessageCount: 0,
      totalMessageCount: 0,
      newestMessageId: null,
    });
  });
});
