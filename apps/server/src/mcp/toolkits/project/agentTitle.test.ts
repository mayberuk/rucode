import { describe, expect, it } from "vite-plus/test";

import { cleanAgentTitle } from "./agentTitle.ts";

describe("cleanAgentTitle", () => {
  it.each([
    [
      "a status, a role and a model",
      "(Merged #69, probes wait on Biruk) Surface touch panel — driver (Sonnet)",
      "Surface touch panel",
    ],
    ["a model before a role", "Surface touch panel (Sonnet) — driver", "Surface touch panel"],
    ["a leading status", "(Blocked) Surface touch panel", "Surface touch panel"],
    ["a status with its detail", "(Waiting on CI) Surface panel", "Surface panel"],
    ["a subject in parentheses", "(Windows) File watcher fixes", "(Windows) File watcher fixes"],
    ["a subject that begins like a status", "(Draft mode) Fix toggle", "(Draft mode) Fix toggle"],
    ["a hyphenated subject", "(Working-tree) Fix restore", "(Working-tree) Fix restore"],
    ["a status with its detail after a hyphen", "(Blocked - CI red) Fix restore", "Fix restore"],
    ["a product named like a model", "Fix hooks (Claude Code)", "Fix hooks (Claude Code)"],
    ["a phrase that begins like a model", "Cut (Carbon footprint)", "Cut (Carbon footprint)"],
    ["a model with its version", "Panel (GPT-5.4)", "Panel"],
    ["a model with its name and effort", "Panel (Claude Opus 5.6, high)", "Panel"],
    ["a model with its role", "Panel (Sonnet driver)", "Panel"],
    ["only one leading status", "(Blocked) (v2) Surface panel", "(v2) Surface panel"],
    ["only one model parenthetical", "Panel (GPT) (Opus)", "Panel (GPT)"],
    ["only one role suffix", "Panel - planner - driver", "Panel - planner"],
    ["a role behind a hyphen", "Surface touch panel - driver", "Surface touch panel"],
    ["a model behind no space", "Surface touch panel(Opus)", "Surface touch panel"],
    ["a role that is not a suffix", "Fix the — driver install", "Fix the — driver install"],
    ["a role outside the list", "Printer — firmware", "Printer — firmware"],
    ["a hyphenated word ending in a role", "Test co-driver", "Test co-driver"],
    ["parentheses in the middle", "Fix (retry) backoff", "Fix (retry) backoff"],
    ["a trailing parenthetical that names no model", "Fix backoff (retry)", "Fix backoff (retry)"],
    ["a word that only begins like a model", "Audio mix (Solo track)", "Audio mix (Solo track)"],
    ["a model that is not in parentheses", "Upgrade to Opus", "Upgrade to Opus"],
    ["nothing left after a model", "(Sonnet)", "(Sonnet)"],
    ["nothing left after a status and a model", "(Waiting) (Opus 5)", "(Waiting) (Opus 5)"],
    ["a status alone", "(Waiting)", "(Waiting)"],
  ])("handles %s", (_name, title, expected) => {
    expect(cleanAgentTitle(title)).toBe(expected);
  });

  it.each([
    "Opus",
    "Sonnet",
    "Haiku",
    "Fable",
    "Claude",
    "GPT",
    "Codex",
    "Sol",
    "Astra",
    "Luna",
    "Terra",
    "Gemini",
    "Argon",
    "Carbon",
    "Neon",
  ])("strips a trailing %s parenthetical", (family) => {
    expect(cleanAgentTitle(`Surface panel (${family} 5.1)`)).toBe("Surface panel");
  });

  it.each(["driver", "planner", "executor", "reviewer", "coordinator"])(
    "strips a trailing %s role",
    (role) => {
      expect(cleanAgentTitle(`Surface panel — ${role}`)).toBe("Surface panel");
    },
  );
});
