import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { PlanEstimate } from "@t3tools/contracts/planCheck";
import type { PullRequestReviewGuide } from "@t3tools/contracts/pullRequestReviewGuide";
import type { BranchNamingOptions } from "@t3tools/contracts/settings";
import type * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";

import type { TextGenerationPolicy } from "./textGenerationPolicy.ts";
import type { ChangeProducer, ThreadTitleForkSource } from "./textGenerationPrompts.ts";

export interface CommitMessageGenerationInput {
  cwd: string;
  branch: string | null;
  stagedSummary: string;
  stagedPatch: string;
  includeBranch?: boolean;
  policy?: TextGenerationPolicy | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface CommitMessageGenerationResult {
  subject: string;
  body: string;
  branch?: string | undefined;
}

export interface PrContentGenerationInput {
  cwd: string;
  baseBranch: string;
  headBranch: string;
  commitSummary: string;
  diffSummary: string;
  diffPatch: string;
  changeRequestTemplate?: string | undefined;
  threadContext?: string | undefined;
  producedBy?: ReadonlyArray<ChangeProducer> | undefined;
  policy?: TextGenerationPolicy | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface PrContentGenerationResult {
  title: string;
  body: string;
}

export interface BranchNameGenerationInput {
  naming?: BranchNamingOptions | undefined;
  cwd: string;
  message: string;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
  /** Limits the model's answer, and separately any wait for a provider update. Startup is not counted. */
  responseTimeout?: `${number} ${Duration.Unit}` | undefined;
}

export interface BranchNameGenerationResult {
  branch: string;
}

export interface ProjectActionsGenerationInput {
  cwd: string;
  projectName: string;
  projectContext: string;
  existingCommands: ReadonlyArray<string>;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null;
}

export interface ProjectActionsGenerationResult {
  actions: ReadonlyArray<{ name: string; command: string; icon: string }>;
}

export interface ThreadTitleGenerationInput {
  linkedContext?: string | undefined;
  cwd: string;
  message: string;
  projectTitle?: string | undefined;
  previousTitle?: string | undefined;
  forkSource?: ThreadTitleForkSource | undefined;
  /** Titles of the existing threads the message names by chip, link, or id. */
  referencedThreadTitles?: ReadonlyArray<string> | undefined;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  instructions?: string | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface ThreadTitleGenerationResult {
  title: string;
  needsRefinement?: boolean | undefined;
  /** The model would not title the thread, so `title` is not one. */
  declined?: boolean | undefined;
}

export interface ThreadRecapGenerationInput {
  cwd: string;
  context: string;
  includedMessageCount: number;
  totalMessageCount: number;
  projectTitle?: string | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface ThreadRecapGenerationResult {
  about: string;
  decided: ReadonlyArray<string>;
  open: ReadonlyArray<string>;
  lastAsk: string;
  lastReply: string;
}

export interface NoteWriteUpGenerationInput {
  cwd: string;
  /** The user's own words. */
  said: string;
  flag: boolean;
  today: string;
  threadTitle: string | null;
  threadContext: string | null;
  repository: string | null;
  /** What the write-up may name as the note's repository; empty when it has one already. */
  repositories: ReadonlyArray<{ name: string; about: ReadonlyArray<string> }>;
  /** Notes this one might repeat. */
  candidates: ReadonlyArray<{ id: string; title: string; said: string }>;
  modelSelection: ModelSelection;
}

export interface NoteWriteUpGenerationResult {
  title: string;
  kind: "problem" | "idea";
  gist: string;
  want: string;
  where: string;
  done: ReadonlyArray<string>;
  ask: {
    question: string;
    /** Which field the chosen answer's sentence replaces. */
    line: "gist" | "want" | "where";
    answers: ReadonlyArray<{ label: string; sentence: string }>;
  } | null;
  blocks: string | null;
  /** A claim only: the caller checks the name and the quote. */
  repository: { name: string; quote: string } | null;
  repeatOf: string | null;
}

export interface NoteRepeatCheckGenerationInput {
  cwd: string;
  report: { said: string; at: string };
  fixed: {
    title: string;
    said: string;
    gist: string;
    want: string;
    where: string;
    done: ReadonlyArray<string>;
    closedAt: string;
  };
  built: { label: string; title: string; description: string; files: ReadonlyArray<string> };
  modelSelection: ModelSelection;
}

export interface NoteRepeatCheckGenerationResult {
  verdict: "same" | "different" | "unsure";
  reason: string;
  tryIt: string | null;
}

export interface PlanCheckGenerationInput {
  cwd?: string;
  plan: string;
  estimate: PlanEstimate;
  otherWork: string;
  modelSelection: ModelSelection;
}

export interface PlanCheckGenerationResult {
  findings: ReadonlyArray<{
    /** Which of the check's five questions it answers. */
    question: 1 | 2 | 3 | 4 | 5;
    found: string;
    change: string;
    /** The model's guesses; null when it could not make one. */
    saves: { minutes: number | null; dollars: number | null };
  }>;
}

export interface HandoffSummaryGenerationInput {
  cwd: string;
  transcript: string;
  /** The summary written for an earlier move; `transcript` then starts where it ends. */
  previousSummary?: string | undefined;
  maxWords: number;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface HandoffSummaryOneTimeApproval {
  quote: string;
  action: string;
  carriedOut: boolean;
}

export interface HandoffSummaryGenerationResult {
  goal: string;
  standingRules: ReadonlyArray<string>;
  standingApprovals: ReadonlyArray<string>;
  usedApprovals: ReadonlyArray<HandoffSummaryOneTimeApproval>;
  decisions: ReadonlyArray<string>;
  done: ReadonlyArray<string>;
  inProgress: ReadonlyArray<string>;
  blocked: ReadonlyArray<string>;
  errorsAndFixes: ReadonlyArray<string>;
  openItems: ReadonlyArray<string>;
  nextStep: string;
}

export interface ReviewGuideStackLayer {
  readonly number: number;
  readonly title: string | null;
  readonly headSha: string | null;
  readonly state: "open" | "closed" | "merged";
}

export interface ReviewGuideGenerationInput {
  /** A scratch checkout of the pull request's head. */
  cwd: string;
  /** The project folder the checkout was made from; the user's own relative paths resolve here. */
  projectCwd: string;
  number: number;
  title: string;
  description: string;
  baseBranch: string;
  baseCommit: string;
  settledReview: string;
  instructions?: string | undefined;
  stack?: ReadonlyArray<ReviewGuideStackLayer> | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export type ReviewGuideGenerationResult = Omit<
  PullRequestReviewGuide,
  "headSha" | "generatedAt" | "modelSelection"
>;

export interface TranscriptionPostProcessingInput {
  cwd: string;
  prompt: string;
  modelSelection: ModelSelection;
}

export interface TranscriptionPostProcessingResult {
  transcription: string;
}

export interface ProviderTextGeneration {
  readonly generateTranscriptionPostProcessing: (
    input: TranscriptionPostProcessingInput,
  ) => Effect.Effect<TranscriptionPostProcessingResult, TextGenerationError>;

  readonly generateCommitMessage: (
    input: CommitMessageGenerationInput,
  ) => Effect.Effect<CommitMessageGenerationResult, TextGenerationError>;

  readonly generatePrContent: (
    input: PrContentGenerationInput,
  ) => Effect.Effect<PrContentGenerationResult, TextGenerationError>;

  readonly generateBranchName: (
    input: BranchNameGenerationInput,
  ) => Effect.Effect<BranchNameGenerationResult, TextGenerationError>;

  readonly generateProjectActions?: (
    input: ProjectActionsGenerationInput,
  ) => Effect.Effect<ProjectActionsGenerationResult, TextGenerationError>;

  readonly generateThreadTitle: (
    input: ThreadTitleGenerationInput,
  ) => Effect.Effect<ThreadTitleGenerationResult, TextGenerationError>;

  readonly generateThreadRecap?: (
    input: ThreadRecapGenerationInput,
  ) => Effect.Effect<ThreadRecapGenerationResult, TextGenerationError>;

  readonly generateNoteWriteUp?: (
    input: NoteWriteUpGenerationInput,
  ) => Effect.Effect<NoteWriteUpGenerationResult, TextGenerationError>;

  readonly checkNoteRepeat?: (
    input: NoteRepeatCheckGenerationInput,
  ) => Effect.Effect<NoteRepeatCheckGenerationResult, TextGenerationError>;

  readonly checkPlan?: (
    input: PlanCheckGenerationInput,
  ) => Effect.Effect<PlanCheckGenerationResult, TextGenerationError>;

  readonly generateHandoffSummary?: (
    input: HandoffSummaryGenerationInput,
  ) => Effect.Effect<HandoffSummaryGenerationResult, TextGenerationError>;

  readonly generateReviewGuide: (
    input: ReviewGuideGenerationInput,
  ) => Effect.Effect<ReviewGuideGenerationResult, TextGenerationError>;
}
