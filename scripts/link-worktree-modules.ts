#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- runs in a copy whose dependencies are not linked yet.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// Third-party entries link to the checkout that `node_modules` points at, workspace ones to this copy.
// Never link a scope or package directory whole: pnpm's relative links would resolve over there.

const TOOL_CACHES = new Set([".cache", ".vite", ".vite-temp", ".vitest-cache", ".astro"]);
const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];

const copy = NodePath.dirname(import.meta.dirname);
const rootModules = NodePath.join(copy, "node_modules");
// Guards a real install: with no symlink, the source would be the copy itself.
if (!NodeFS.lstatSync(rootModules).isSymbolicLink()) {
  throw new Error(`${rootModules} is not a symlink to another checkout's node_modules.`);
}
const source = NodePath.dirname(NodeFS.realpathSync(rootModules));

interface Manifest {
  readonly name?: string;
  readonly [field: string]: unknown;
}

const readManifest = (dir: string): Manifest =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(copy, dir, "package.json"), "utf8"));

const lines = NodeFS.readFileSync(NodePath.join(copy, "pnpm-workspace.yaml"), "utf8").split("\n");
const start = lines.indexOf("packages:") + 1;
if (start === 0) throw new Error("pnpm-workspace.yaml lists no packages.");
const rest = lines.slice(start);
// Comments and blank lines may sit anywhere in the list; the next key ends it.
const end = rest.findIndex((line) => !/^(?:\s|#|$)/u.test(line));
const globs = (end === -1 ? rest : rest.slice(0, end)).flatMap(
  (line) => /^\s+- +["']?([^"'#\s]+)/u.exec(line)?.[1] ?? [],
);
const excluded = globs
  .filter((glob) => glob.startsWith("!"))
  .map((glob) => `${glob.slice(1)}/package.json`);

const members = [
  ".",
  ...globs
    .filter((glob) => !glob.startsWith("!"))
    .flatMap((glob) =>
      NodeFS.globSync(`${glob}/package.json`, { cwd: copy, exclude: excluded }).map((file) =>
        NodePath.dirname(file),
      ),
    ),
];
const manifests = new Map(members.map((dir) => [dir, readManifest(dir)]));
const workspacePackages = new Map(
  Array.from(manifests, ([dir, { name }]) => [name, NodePath.join(copy, dir)] as const),
);

// Declared local dependencies, so one the source has not installed yet still resolves.
function localDependencies(dir: string): Map<string, string> {
  const local = new Map<string, string>();
  for (const field of DEPENDENCY_FIELDS) {
    const dependencies = (manifests.get(dir)?.[field] ?? {}) as Record<string, string>;
    for (const [name, spec] of Object.entries(dependencies)) {
      if (spec.startsWith("workspace:")) {
        const alias = /^workspace:(.+)@/u.exec(spec)?.[1];
        const target = workspacePackages.get(alias ?? name);
        // Without this, the source checkout's copy would be linked in its place.
        if (!target) throw new Error(`${dir}: ${name} (${spec}) is not a package of this copy.`);
        local.set(name, target);
      } else if (/^(?:file|link):/u.test(spec)) {
        // A directory dependency is our code too; a tarball is third-party.
        const target = NodePath.resolve(copy, dir, spec.slice(spec.indexOf(":") + 1));
        const stats = NodeFS.statSync(target, { throwIfNoEntry: false });
        if (!stats) throw new Error(`${dir}: ${name} (${spec}) is not in this copy.`);
        if (stats.isDirectory()) local.set(name, target);
      }
    }
  }
  return local;
}

function link(path: string, target: string): void {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.symlinkSync(target, path);
}

function entries(dir: string): NodeFS.Dirent[] {
  return NodeFS.existsSync(dir) ? NodeFS.readdirSync(dir, { withFileTypes: true }) : [];
}

// Code of the source checkout itself, as opposed to a package installed there.
function isSourceCode(path: string): boolean {
  if (!NodeFS.existsSync(path)) return false;
  const inside = NodePath.relative(source, NodeFS.realpathSync(path));
  return !inside.startsWith("..") && !inside.split(NodePath.sep).includes("node_modules");
}

// A link on the way to a member's node_modules would send the writes below into another checkout.
for (const dir of members) {
  const modules = NodePath.join(copy, dir, "node_modules");
  const stats = NodeFS.lstatSync(modules, { throwIfNoEntry: false });
  const real = NodeFS.realpathSync(NodePath.join(copy, dir));
  if (real !== NodePath.join(NodeFS.realpathSync(copy), dir) || stats?.isDirectory()) {
    throw new Error(`${modules} is not the copy's own: expected a link or nothing there.`);
  }
}

// All resolved before any link changes, so a bad manifest leaves the copy as it was.
const locals = new Map(members.map((dir) => [dir, localDependencies(dir)]));

for (const [dir, local] of locals) {
  const from = NodePath.join(source, dir, "node_modules");
  const to = NodePath.join(copy, dir, "node_modules");
  if (NodeFS.lstatSync(to, { throwIfNoEntry: false })?.isSymbolicLink()) NodeFS.unlinkSync(to);
  if (!NodeFS.existsSync(from) && local.size === 0) continue;
  NodeFS.mkdirSync(to, { recursive: true });

  const names = entries(from).flatMap((entry) => {
    if (TOOL_CACHES.has(entry.name)) return [];
    // A scope directory must be real, so each package in it can be linked on its own.
    if (!entry.name.startsWith("@") || !entry.isDirectory()) return [entry.name];
    return entries(NodePath.join(from, entry.name)).map((child) => `${entry.name}/${child.name}`);
  });
  for (const name of new Set([...names, ...local.keys()])) {
    const path = NodePath.join(to, name);
    const own = local.get(name) ?? workspacePackages.get(name);
    // Left out when the copy has removed or renamed it, as a fresh install would.
    if (!own && isSourceCode(NodePath.join(from, name))) continue;
    link(path, own ? NodePath.relative(NodePath.dirname(path), own) : NodePath.join(from, name));
  }
}
