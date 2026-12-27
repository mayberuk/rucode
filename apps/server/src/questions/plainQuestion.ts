import type { DpQuestion } from "./dpQuestions.ts";

type Option = DpQuestion["options"][number];

export interface PlainQuestion {
  readonly question: string;
  readonly why: string | null;
  readonly options: ReadonlyArray<Option>;
  /** Nobody can do it yet, so it is not waiting for the person. */
  readonly later: boolean;
  /** `question` is a note between agents that no rewording makes plain. */
  readonly agentNotes?: true;
}

const firstUpper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Agents write Markdown; these texts are shown as they are. */
const plain = (text: string) => text.replace(/\*\*(.+?)\*\*/g, "$1").replace(/`([^`\n]+)`/g, "$1");

/** The work's name: "study-plan-2026-12" is "Study plan". */
export const workName = (slug: string) => {
  const words = slug
    .replace(/[-_]\d{4}([-_]\d{2}){0,2}$/, "")
    .replace(/[-_]+/g, " ")
    .trim();
  return firstUpper(words || slug);
};

const STEP = /^Person-only step: (.+?)(?: \(((?:waits|done when):.*)\))?\. Can this be done\?$/s;
const PROBE = /^Live probe \S+ needs a person: (.+) \(proves: (.*)\)\. What did it show\?$/s;
const GRANT = /^\S+ names a (merge|publish) and no grant allows one\. May the run \1 it\?$/;

/**
 * Whether a phase, part or wave stops until the step is done, so that it can be done now. dp asks
 * for every step when a build starts, and all others are about something not built yet.
 */
const holdsUpWork = (details: string) => {
  const waits = /^waits: (.*?)(?:; done when:|$)/s.exec(details)?.[1] ?? "";
  return !/^(?:nothing|none)\b/i.test(waits) && /\b(?:phase|part|wave)s?\s+[\w-]/i.test(waits);
};

const STEP_LABELS: Readonly<Record<string, Pick<Option, "label" | "effect">>> = {
  done: { label: "I've done it", effect: "The agents carry on." },
  no: { label: "It won't be done", effect: "The agents plan without it." },
};

/**
 * What the person reads for a question from dp. A dp that sends no separate facts writes its own
 * notes into the text, and those are taken out here.
 */
export function plainQuestion(question: DpQuestion): PlainQuestion {
  const worded = reword(question);
  return {
    ...worded,
    question: plain(worded.question),
    why: worded.why === null ? null : plain(worded.why),
    options: worded.options.map((option) => ({ ...option, label: plain(option.label) })),
  };
}

function reword(question: DpQuestion): PlainQuestion {
  const { question: text, options, why, later } = question;
  const step = STEP.exec(text);
  if (step !== null) {
    const notYet = later || !holdsUpWork(step[2] ?? "");
    return {
      question: firstUpper(step[1]!),
      why,
      // "Later" closes the step for good and tells no agent, so leaving it open says it better.
      options: options
        .filter((option) => option.key !== "later")
        .map((option) => ({ ...option, ...STEP_LABELS[option.key] })),
      later: notYet,
      ...(notYet ? { agentNotes: true } : {}),
    };
  }
  const probe = PROBE.exec(text);
  if (probe !== null) {
    return {
      question: `Try it by hand: ${probe[1]!}`,
      why: why ?? `This shows whether it works: ${probe[2]!}.`,
      options,
      later: true,
      agentNotes: true,
    };
  }
  const grant = GRANT.exec(text);
  if (grant !== null) {
    const work = question.initiative === null ? "this work" : workName(question.initiative);
    return {
      question: `May the agents ${grant[1]!} ${work} themselves once it is finished?`,
      why: why ?? `The plan ends with a ${grant[1]!}, and that needs your yes.`,
      options: options.map((option) =>
        option.key === "no"
          ? {
              ...option,
              label: `No, I'll ${grant[1]!} it myself`,
              effect: "It stays finished until you do.",
            }
          : option.key === "yes"
            ? { ...option, effect: `They ${grant[1]!} it as soon as it is finished.` }
            : option,
      ),
      later,
    };
  }
  return { question: text, why, options, later };
}
