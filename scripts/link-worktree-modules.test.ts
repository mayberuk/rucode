// oxlint-disable effecttsgo/node-builtin-import -- Drives the real script and compiler on a workspace on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it, onTestFinished } from "vite-plus/test";

const tsc = NodeModule.createRequire(import.meta.url).resolve("typescript-legacy/bin/tsc");

const write = (root: string, file: string, content: string) => {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, file), content);
};
const symlink = (root: string, file: string, target: string) => {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
  NodeFS.symlinkSync(target, NodePath.join(root, file));
};
const manifest = (name: string, dependencies: Record<string, string> = {}) =>
  JSON.stringify({ name, type: "module", exports: { ".": "./index.ts" }, dependencies });

// A checkout as pnpm leaves it, with relative links between workspace packages.
function writeCheckout(root: string) {
  write(
    root,
    "pnpm-workspace.yaml",
    'packages:\n  - packages/*\n# not a key\n  - "!packages/skip"\n  - scripts\n  - extra',
  );
  // Excluded, so its name must not shadow the third-party dependency.
  write(root, "packages/skip/package.json", manifest("third"));
  write(root, "package.json", manifest("root"));
  write(root, "packages/neighbour/package.json", manifest("@fake/neighbour"));
  write(root, "packages/neighbour/index.ts", "export const value: number = 1;\n");
  for (const dir of ["packages/consumer", "scripts"]) {
    const dependencies = { "@fake/neighbour": "workspace:*", third: "1.0.0" };
    write(root, `${dir}/package.json`, manifest(`@fake/${dir}`, dependencies));
    write(root, `${dir}/index.ts`, 'export { value } from "@fake/neighbour";\n');
    write(
      root,
      `${dir}/tsconfig.json`,
      '{"compilerOptions":{"module":"nodenext","strict":true,"noEmit":true,"types":[]},"include":["index.ts"]}',
    );
  }
  // Listed by name, so it stays a member when it is a link.
  write(root, "extra/package.json", manifest("@fake/extra", { third: "1.0.0" }));
  symlink(root, "extra/node_modules/third", "../../node_modules/.pnpm/third");
  write(root, "node_modules/.pnpm/third/index.js", "");
  write(root, "node_modules/.vitest-cache/results.json", "{}");
  symlink(root, "packages/consumer/node_modules/@fake/neighbour", "../../../neighbour");
  symlink(root, "packages/consumer/node_modules/third", "../../../node_modules/.pnpm/third");
  symlink(root, "scripts/node_modules/@fake/neighbour", "../../../packages/neighbour");
  symlink(root, "scripts/node_modules/third", "../../node_modules/.pnpm/third");
}

// A source checkout and a copy of it, set up the way dispatch leaves a new worktree.
function makeCopy() {
  const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "link-worktree-modules-"));
  onTestFinished(() => NodeFS.rmSync(temp, { recursive: true, force: true }));
  const source = NodePath.join(temp, "source");
  const copy = NodePath.join(temp, "copy");
  writeCheckout(source);
  NodeFS.cpSync(source, copy, {
    recursive: true,
    filter: (path) => NodePath.basename(path) !== "node_modules",
  });
  NodeFS.cpSync(
    NodePath.join(import.meta.dirname, "link-worktree-modules.ts"),
    NodePath.join(copy, "scripts/link-worktree-modules.ts"),
  );
  // What dispatch does before setup: each ignored path becomes a link to the source's.
  for (const path of ["node_modules", "scripts/node_modules"]) {
    symlink(copy, path, NodePath.join(source, path));
  }

  return { source, copy };
}

// Every path under a directory with each link's target, following no link.
const listing = (dir: string): string[] =>
  NodeFS.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = NodePath.join(dir, entry.name);
    if (entry.isSymbolicLink()) return [`${path} -> ${NodeFS.readlinkSync(path)}`];
    return entry.isDirectory() ? [path, ...listing(path)] : [path];
  });

const exists = (path: string) => NodeFS.lstatSync(path, { throwIfNoEntry: false }) !== undefined;

const runLinker = (copy: string) =>
  NodeChildProcess.spawnSync(process.execPath, ["scripts/link-worktree-modules.ts"], {
    cwd: copy,
    encoding: "utf8",
  });

it("typechecks a linked copy against the copy's own workspace packages", () => {
  const { source, copy } = makeCopy();
  const before = listing(source);
  expect(runLinker(copy).status).toBe(0);
  expect(listing(source)).toEqual(before);
  expect(exists(NodePath.join(copy, "node_modules/.vitest-cache"))).toBe(false);
  write(copy, "packages/neighbour/index.ts", 'export const value: number = "planted";\n');

  for (const dir of ["packages/consumer", "scripts"]) {
    const typecheck = NodeChildProcess.spawnSync(process.execPath, [tsc, "-p", "."], {
      cwd: NodePath.join(copy, dir),
      encoding: "utf8",
    });
    expect(typecheck.stdout).toContain("neighbour/index.ts(1,14): error TS2322");
    expect(NodeFS.realpathSync(NodePath.join(copy, dir, "node_modules/third"))).toBe(
      NodeFS.realpathSync(NodePath.join(source, "node_modules/.pnpm/third")),
    );
  }
});

it("fails, changing nothing, when the copy lacks a workspace package it depends on", () => {
  const { copy } = makeCopy();
  NodeFS.rmSync(NodePath.join(copy, "packages/neighbour"), { recursive: true });

  const result = runLinker(copy);

  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("@fake/neighbour (workspace:*) is not a package of this copy.");
  expect(NodeFS.lstatSync(NodePath.join(copy, "node_modules")).isSymbolicLink()).toBe(true);
});

it("leaves out a package the copy removed but the source still has installed", () => {
  const { copy } = makeCopy();
  NodeFS.rmSync(NodePath.join(copy, "packages/neighbour"), { recursive: true });
  for (const dir of ["packages/consumer", "scripts"]) {
    write(copy, `${dir}/package.json`, manifest(`@fake/${dir}`, { third: "1.0.0" }));
  }

  expect(runLinker(copy).status).toBe(0);

  for (const dir of ["packages/consumer", "scripts"]) {
    expect(exists(NodePath.join(copy, dir, "node_modules/@fake/neighbour"))).toBe(false);
    expect(exists(NodePath.join(copy, dir, "node_modules/third"))).toBe(true);
  }
});

it("fails when the copy lacks a directory dependency", () => {
  const { copy } = makeCopy();
  write(copy, "packages/consumer/package.json", manifest("@fake/c", { gone: "file:../gone" }));

  const result = runLinker(copy);

  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("gone (file:../gone) is not in this copy.");
});

it("refuses a member directory that leads out of the copy", () => {
  const { source, copy } = makeCopy();
  NodeFS.rmSync(NodePath.join(copy, "extra"), { recursive: true });
  symlink(copy, "extra", NodePath.join(source, "extra"));
  const before = listing(source);

  const result = runLinker(copy);

  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("is not the copy's own");
  expect(listing(source)).toEqual(before);
});
