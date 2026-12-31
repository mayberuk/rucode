import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { NoteChipRef } from "~/lib/noteContext";

import { noteLinkOptions, notesSearchFromUrl, openNoteOf } from "./notesSearch.logic";

const note: NoteChipRef = {
  environmentId: EnvironmentId.make("laptop"),
  projectId: ProjectId.make("widgets"),
  key: "42",
  tracker: "notes",
  host: "notes",
  scope: "notes",
  title: "Check the widget preview",
};

const noSearch = {
  tab: undefined,
  by: undefined,
  repository: undefined,
  five: undefined,
  environmentId: undefined,
  projectId: undefined,
  key: undefined,
};

describe("notesSearchFromUrl", () => {
  it("supplies every own key even when the URL has no params", () => {
    expect(notesSearchFromUrl({})).toStrictEqual(noSearch);
  });

  it.each([
    { label: "empty strings", value: "" },
    { label: "whitespace", value: " \t\n " },
    { label: "null", value: null },
    { label: "booleans", value: false },
    { label: "arrays", value: ["widgets"] },
    { label: "objects", value: { key: "42" } },
  ])("replaces $label with own undefined keys", ({ value }) => {
    const raw = {
      tab: value,
      by: value,
      repository: value,
      five: value,
      environmentId: value,
      projectId: value,
      key: value,
    };

    expect(notesSearchFromUrl(raw)).toStrictEqual(noSearch);
  });

  it("trims each param and ignores unrelated URL fields", () => {
    expect(
      notesSearchFromUrl({
        environmentId: " laptop ",
        projectId: " widgets ",
        key: " 42 ",
        host: "notes",
        scope: "notes",
      }),
    ).toStrictEqual({
      ...noSearch,
      environmentId: "laptop",
      projectId: "widgets",
      key: "42",
    });
  });

  it.each([
    { label: "one character", value: "a", expected: "a" },
    { label: "one below the limit", value: "a".repeat(199), expected: "a".repeat(199) },
    { label: "the exact limit", value: "a".repeat(200), expected: "a".repeat(200) },
    { label: "one past the limit", value: "a".repeat(201), expected: "a".repeat(200) },
    {
      label: "a full surrogate pair at the limit",
      value: `${"a".repeat(198)}😀z`,
      expected: `${"a".repeat(198)}😀`,
    },
    {
      label: "a split surrogate pair at the limit",
      value: `${"a".repeat(199)}😀`,
      expected: "a".repeat(199),
    },
  ])("trims before capping every param at $label", ({ value, expected }) => {
    const padded = ` ${value} `;

    expect(
      notesSearchFromUrl({ environmentId: padded, projectId: padded, key: padded }),
    ).toStrictEqual({
      ...noSearch,
      environmentId: expected,
      projectId: expected,
      key: expected,
    });
  });

  it.each([
    { value: 42, expected: "42" },
    { value: 0, expected: "0" },
    { value: -1, expected: "-1" },
  ])("reads the bare number $value as a string in every param", ({ value, expected }) => {
    expect(
      notesSearchFromUrl({ environmentId: value, projectId: value, key: value }),
    ).toStrictEqual({
      ...noSearch,
      environmentId: expected,
      projectId: expected,
      key: expected,
    });
  });

  it.each(["open", "closed", "someday"])("reads the %s tab", (tab) => {
    expect(notesSearchFromUrl({ tab })).toStrictEqual({ ...noSearch, tab });
  });

  it.each(["Open", "done", "picked-up", 1])("falls back from %j, which is no tab", (tab) => {
    expect(notesSearchFromUrl({ tab })).toStrictEqual(noSearch);
  });

  it.each([
    { five: true, expected: true },
    { five: 1, expected: true },
    { five: false, expected: undefined },
    { five: 5, expected: undefined },
    { five: "yes", expected: undefined },
  ])("reads five=$five as $expected", ({ five, expected }) => {
    expect(notesSearchFromUrl({ five })).toStrictEqual({ ...noSearch, five: expected });
  });

  it("drops the search text of an old address", () => {
    expect(notesSearchFromUrl({ q: "widget preview" })).toStrictEqual(noSearch);
  });
});

describe("noteLinkOptions", () => {
  it("opens the full chip on /notes, in the list itself", () => {
    expect(noteLinkOptions(note)).toStrictEqual({
      to: "/notes",
      search: { ...noSearch, environmentId: "laptop", projectId: "widgets", key: "42" },
    });
  });
});

describe("openNoteOf", () => {
  const address = { environmentId: "laptop", projectId: "widgets", key: 42 };

  it("names the note by environment and key, with or without the project of an old link", () => {
    expect(openNoteOf(notesSearchFromUrl(address))).toStrictEqual({
      environmentId: "laptop",
      key: "42",
    });
    expect(openNoteOf(notesSearchFromUrl({ ...address, projectId: undefined }))).toStrictEqual({
      environmentId: "laptop",
      key: "42",
    });
  });

  it.each(["environmentId", "key"])("names no note without its %s", (field) => {
    expect(openNoteOf(notesSearchFromUrl({ ...address, [field]: undefined }))).toBeNull();
  });
});
