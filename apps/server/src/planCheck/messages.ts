// oxlint-disable t3code/no-em-dash-copy -- Dispatch parses em dashes as field separators in this protocol.
import type { PlanCheckState, PlanEstimate } from "@t3tools/contracts/planCheck";
import type { PlanCheckGenerationResult } from "../textGeneration/TextGeneration.ts";

const line = (text: string) => text.replace(/\s+/gu, " ").trim();
const field = (text: string) => line(text).replaceAll("—", "-");

export function checkMessage(
  id: string,
  at: string,
  model: string,
  estimate: PlanEstimate,
  findings: PlanCheckGenerationResult["findings"],
) {
  const { likelyMinutes, highMinutes, dollars } = estimate;
  if (likelyMinutes == null || highMinutes == null || dollars == null) return null;
  return [
    "Time and cost check",
    `- Check: ${id} — at: ${at} — model: ${field(model)}`,
    `- Before: likely ${likelyMinutes}m, high ${highMinutes}m, USD ${dollars.likely}–${dollars.high}`,
    ...findings.map(({ found, change, saves }) => {
      const saving =
        saves.minutes === null || saves.dollars === null
          ? ""
          : ` — saves: ${saves.minutes}m, USD ${saves.dollars}`;
      return `- Finding: ${field(found)} — change: ${field(change)}${saving}`;
    }),
  ].join("\n");
}

export function approvalMessage({ title, start }: PlanCheckState) {
  return [
    `Plan ${line(title)} is approved. Go ahead.`,
    ...start.choices.map(({ text, label }) => `${line(text)}: ${line(label)}`),
  ].join("\n");
}
