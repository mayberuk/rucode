import type { DpQuestion } from "./dpQuestions.ts";

type Option = DpQuestion["options"][number] & {
  /** For a button, where `label` is too long for one. */
  readonly shortLabel?: string;
};

export interface PlainQuestion {
  readonly question: string;
  readonly why: string | null;
  readonly options: ReadonlyArray<Option>;
  /** Nobody can do it yet, so it is not waiting for the person. */
  readonly later: boolean;
  /** `question` is a note between agents that no rewording makes plain. */
  readonly agentNotes?: true;
  /** Set to null where dp's note on what is new says nothing to a person. */
  readonly changed?: null;
}

const firstUpper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Agents write Markdown; these texts are shown as they are. */
const plain = (text: string) => text.replace(/\*\*(.+?)\*\*/g, "$1").replace(/`([^`\n]+)`/g, "$1");

/** The work's name: "study-plan-2026-12" is "Study plan". */
export const workName = (slug: string) => {
  const words = slug
    .replace(/^standalone:/, "")
    .replace(/[-_]\d{4}([-_]\d{2}){0,2}$/, "")
    .replace(/[-_]+/g, " ")
    .trim();
  return firstUpper(words || slug);
};

const STEP = /^Person-only step: (.+?)(?: \(((?:waits|done when):.*)\))?\. Can this be done\?$/s;
const PROBE = /^Live probe \S+ needs a person: (.+) \(proves: (.*)\)\. What did it show\?$/s;
const GRANT =
  /^(\S+?)(?:\.md)? names a (merge|publish) and no grant allows one\. May the run \2 it\?$/;

// The sentence dp's fix loop writes when it stops and asks what to do.
const FIX_LOOP =
  /^The automatic repair stopped in step (\d+)(?: \((.+?)\))? of the (.+?) branch(?: while working on task \S+?)?\. (?:The review flagged "(.*)"\. )?(No repair was attempted|It tried to fix the problem once|It tried to fix the problem \d+ times)\. (.*?)What should happen next\?$/s;

const FIX_LOOP_EFFECTS: Readonly<Record<string, string>> = {
  "try-again": "The fixer gets one more go at it.",
  "take-over": "The fixer stops, and the main agent fixes it.",
  widen: "The fixer may edit that too, and gets one more go.",
};

const short = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

/** Two stuck runs must not read alike, so the question names the work and, where it has one, the part. */
const stuckName = ({ initiative, decision }: DpQuestion, part: string) => {
  // A run without its own checkout is called "wave-1" in every repository, so the folder names it.
  const own = /^wave-\d+$/.test(part) ? (decision?.dir.split("/").findLast(Boolean) ?? part) : part;
  if (initiative === null || initiative.startsWith("standalone:")) return workName(own);
  return initiative === own ? workName(initiative) : `${workName(initiative)}, ${own} part`;
};

/** A button holds few file names, so a long list moves under it, where all of it can be read. */
const widenOption = (option: Option): Option => {
  const names = /^Also let it change (.+), then try again$/s.exec(option.label)?.[1];
  const files = names?.split(", ") ?? [];
  if (files.length <= 2 && option.label.length <= 100) return option;
  const more = files.length === 1 ? "one more file" : `${files.length} more files`;
  return {
    ...option,
    shortLabel: `Also let it change ${more}, then try again`,
    effect: `The fixer may also edit ${names!}.`,
  };
};

// As dispatch reads the same words in `holdsUpBuild`: the merge and what is ruled out come out first.
const ASIDE_PHASE = /\((?:phase|wave)s?(?:[ ,–-]|and|\d[\w.]*)*\)/i;
const RULED_OUT = /\bnot [^,;]*? but\b|\bnot [^,;]*|\bno [^;]*/gi;
const COMES_AFTER =
  /\b(?:part(?:['’]s)? )?(?:merg(?:e[sd]?|ing)|acceptance|releas(?:e[sd]?|ing))\b(?: of (?:this|the) (?:part|phase|wave))?(?: into \S+)?/gi;
const WORK =
  /\b(?:phase|wave)s?\s+[\w-]|^\s*parts?\s+[\w-]|\b(?:every|all|each|any|whole|entire) (?:phase|wave|part|build)s?\b|\b(?:first|second|third|next|last|final) (?:phase|wave)s?\b/i;

/**
 * Whether a phase, part or wave stops until the step is done, so that it can be done now. dp asks
 * for every step when a build starts, and all others are about something not built yet.
 */
const holdsUpWork = (details: string) => {
  const waits = /^waits: (.*?)(?:; done when:|$)/s.exec(details)?.[1] ?? "";
  if (/^(?:nothing|none)\b/i.test(waits)) return false;
  if (ASIDE_PHASE.test(waits)) return true;
  return WORK.test(
    waits
      .replace(/\([^)]*\)/g, "")
      .replace(/\bnot (?:only|just|merely|simply)\b/gi, "")
      .replace(RULED_OUT, " ")
      .replace(COMES_AFTER, " "),
  );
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
  const stuck = FIX_LOOP.exec(text);
  if (stuck !== null) {
    const [, step, title, part, fault, tries, reason] = stuck;
    // Kept under the length at which a row would show only "What should happen next?".
    const on = title ? `on “${short(title, 56)}”` : `at step ${step!}`;
    return {
      question: `${short(stuckName(question, part!), 40)} is stuck ${on}. What should happen next?`,
      changed: null,
      why:
        why ??
        [
          // dp quotes the fault the way Go quotes a string.
          fault ? `${fault.replace(/\\(["\\])/g, "$1")}.` : null,
          tries!.replace(/^It tried to fix the problem/, "The fixer tried") + ".",
          reason!.trim(),
        ]
          .filter(Boolean)
          .join(" "),
      // dp offers to widen only where trying again as before would stop at the same place.
      options: options
        .toSorted((a, b) => Number(b.key === "widen") - Number(a.key === "widen"))
        .map((option) => {
          const worded = option.key === "widen" ? widenOption(option) : option;
          return { ...worded, effect: worded.effect ?? FIX_LOOP_EFFECTS[option.key] };
        }),
      later,
    };
  }
  const grant = GRANT.exec(text);
  if (grant !== null) {
    const [, plan, action] = grant;
    const { initiative } = question;
    const part = question.part || plan;
    const whole = initiative === null ? "this work" : workName(initiative);
    const work =
      initiative === null || part === initiative ? whole : `the ${part} part of ${whole}`;
    return {
      question: `May the agents ${action} ${work} themselves once it is finished?`,
      why: why ?? `The plan ends with a ${action}, and that needs your yes.`,
      options: options.map((option) =>
        option.key === "no"
          ? {
              ...option,
              label: `No, I'll ${action} it myself`,
              effect: "It stays finished until you do.",
            }
          : option.key === "yes"
            ? { ...option, effect: `They ${action} it as soon as it is finished.` }
            : option,
      ),
      later,
    };
  }
  return { question: text, why, options, later };
}
