import { describe, expect, it } from "@effect/vitest";

import { repositoryFromWords } from "./noteRepository.ts";

const known = ["acme/storefront", "acme/field-app", "acme/app"];
const storefront = (quote: string) => ({ name: "acme/storefront", quote });

describe("repositoryFromWords", () => {
  it.each([
    ["the words name it", "Storefront  checkout is slow", storefront("storefront checkout")],
    ["another's name is only part of a word", "storefront apps hang", storefront("storefront")],
  ])("keeps the claim when %s", (_name, said, claim) => {
    expect(repositoryFromWords(said, claim, known)).toEqual(claim);
  });

  it.each([
    ["the repository is unknown", "the shop is slow", { name: "acme/shop", quote: "the shop" }],
    ["the quote is not in the words", "checkout is slow", storefront("the storefront")],
    ["the quote is too short to point anywhere", "it is slow", storefront("it")],
    ["the words also name another", "like field-app, checkout is slow", storefront("checkout")],
    ["the words name two", "storefront and app both hang", storefront("storefront")],
  ])("drops the claim when %s", (_name, said, claim) => {
    expect(repositoryFromWords(said, claim, known)).toBeNull();
  });
});
