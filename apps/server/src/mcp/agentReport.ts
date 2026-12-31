import type { AgentReport } from "@t3tools/contracts/chief";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { renderReport, textWithoutReport } from "@t3tools/shared/chief/mail";
import * as Effect from "effect/Effect";

const MAX_CHARS = 120_000;

/** The message as text that carries its report too, and what the sender wrote around the report. */
export const composeAgentMessage = Effect.fn("Mcp.composeAgentMessage")(function* (input: {
  readonly message: string;
  readonly report?: AgentReport | undefined;
}) {
  const { message, report } = input;
  if (report === undefined) return { text: message };
  if (report.kind === "question" && report.withoutAnswer === undefined)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "This message was not sent. A question needs `withoutAnswer`: what you will do if no answer comes. `Nothing, I'll wait` is a fine answer.",
    });
  // A linked server sends the report inside the message as well, for a RuCode that has no reports.
  const own = textWithoutReport(report, message);
  // Trimmed as any message is, so a retry matches what a RuCode without reports kept of it.
  const text = renderReport(report, own).trimEnd();
  if (text.length > MAX_CHARS)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `This message was not sent. With its details it is ${text.length.toLocaleString("en-US")} characters, and ${MAX_CHARS.toLocaleString("en-US")} is the most. Shorten the details, or save them in a file and name it.`,
    });
  return { text, report: { fields: report, text: own } };
});
