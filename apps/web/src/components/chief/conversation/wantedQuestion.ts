import * as Atom from "effect/reactivity/Atom";

/** The card id of the question the person asked to see, until the message box shows it. */
export const wantedQuestionAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-chief-wanted-question"),
);
