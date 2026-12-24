// oxlint-disable effecttsgo/node-builtin-import -- Drives the real shell script against fake node and forwarder programs.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const LAN_URL = "http://192.168.7.7:9999/";
const STOPS_AT = "2026-12-24T01:00:00Z";
const CODE = "PAIRCODE123";

// Answers as the built server's `serve` and `auth pairing create`, and exits 64 on other arguments.
const fakeServer = `
import * as fs from "node:fs";
import * as http from "node:http";
const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
const only = (expected) => {
  if (JSON.stringify(args) !== JSON.stringify(expected)) process.exit(64);
};
const file = (name) => process.env.FAKE_DIR + "/" + name;
if (args[1] === "serve") {
  const home = flag("--base-dir");
  const port = flag("--port");
  only(["apps/server/dist/bin.mjs", "serve", "--base-dir", home, "--host", "127.0.0.1", "--port", port, "--no-browser"]);
  const inherited = Object.entries(process.env).filter(
    ([name]) => name.startsWith("T3CODE_") || name === "VITE_DEV_SERVER_URL",
  );
  fs.writeFileSync(file("serve.json"), JSON.stringify({ home, port, pid: process.pid, env: Object.fromEntries(inherited) }));
  console.log("Pairing URL: http://127.0.0.1/pair#token=STARTUPCODE");
  process.on("SIGTERM", () => {
    fs.writeFileSync(file("server-stopped"), "");
    process.exit(0);
  });
  if (process.env.FAKE_SERVER === "crash") process.exit(1);
  // Bounds a leftover process when the script under test fails to stop it.
  setTimeout(() => process.exit(1), 60_000);
  http
    .createServer((request, response) => {
      if (process.env.FAKE_SERVER === "interrupted") process.kill(process.ppid, "SIGTERM");
      if (process.env.FAKE_SERVER) return response.writeHead(503).end();
      response.writeHead(request.url === "/.well-known/t3/environment" ? 200 : 404).end("{}");
    })
    .listen(Number(port), "127.0.0.1");
} else {
  const { home } = JSON.parse(fs.readFileSync(file("serve.json"), "utf8"));
  only(["apps/server/dist/bin.mjs", "auth", "pairing", "create", "--base-dir", home, "--base-url", "${LAN_URL}", "--json"]);
  if (process.env.FAKE_PAIRING === "fail") process.exit(1);
  console.log(JSON.stringify({ credential: "${CODE}", pairUrl: "${LAN_URL}pair#token=${CODE}" }, null, 2));
}
`;

const fakeNode = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DIR/node-argv"
case "$1" in
  -e) exec "$REAL_NODE" "$@" ;;
  *) exec "$REAL_NODE" "$FAKE_DIR/server.mjs" "$@" ;;
esac
`;

const fakeForwarder = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_DIR/forwarder-argv"
pwd -P > "$FAKE_DIR/forwarder-cwd"
case "$1" in
  start)
    [ "$2 $3 $5 $7 $8 $9 $#" = "--asked --port --ttl-hours --login-code see-pairing-link --json 9" ] || exit 64
    if [ "\${FAKE_FORWARDER:-}" = refuse ]; then
      echo "fleet-lan: a copy of demo is already running; stop it first" >&2
      exit 5
    fi
    sleep 60 >/dev/null 2>&1 &
    echo $! > "$FAKE_DIR/forwarder-pid"
    [ "\${FAKE_FORWARDER:-}" != interrupt ] || kill -TERM "$PPID"
    printf '{"url":"${LAN_URL}","code":"see-pairing-link","stopsAt":"${STOPS_AT}","pid":%s,"mode":"pass-through"}\\n' "$!"
    ;;
  stop) [ $# -eq 1 ] && kill "$(cat "$FAKE_DIR/forwarder-pid")" ;;
  *) exit 64 ;;
esac
`;

// Each reading comes from a list, so the readiness deadline passes without waiting for it.
const fakeDate = `#!/bin/sh
[ "$*" = "+%s" ] || exit 64
read -r reading < "$FAKE_DIR/clock"
sed -i.bak 1d "$FAKE_DIR/clock"
echo "$reading"
`;

type Checkout = Awaited<ReturnType<typeof makeCheckout>>;

async function makeCheckout({ built = true } = {}) {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-lan-copy-")),
  );
  const checkout = NodePath.join(root, "checkout");
  const fakes = NodePath.join(root, "fakes");
  const temp = NodePath.join(root, "temp");
  const script = NodePath.join(checkout, "scripts/lan-copy.sh");
  for (const directory of [
    NodePath.join(checkout, "scripts"),
    NodePath.join(checkout, "apps/server/dist"),
    NodePath.join(fakes, "bin"),
    temp,
  ]) {
    await NodeFSP.mkdir(directory, { recursive: true });
  }
  await NodeFSP.copyFile(NodePath.resolve(import.meta.dirname, "lan-copy.sh"), script);
  if (built) await NodeFSP.writeFile(NodePath.join(checkout, "apps/server/dist/bin.mjs"), "");
  await NodeFSP.writeFile(NodePath.join(fakes, "server.mjs"), fakeServer);
  await NodeFSP.writeFile(NodePath.join(fakes, "bin/node"), fakeNode, { mode: 0o755 });
  await NodeFSP.writeFile(NodePath.join(fakes, "fleet-lan.sh"), fakeForwarder);
  return { root, checkout, fakes, temp, script };
}

function start(
  { fakes, temp, script, root }: Checkout,
  { env = {}, args = [] }: { env?: NodeJS.ProcessEnv; args?: ReadonlyArray<string> } = {},
) {
  const child = NodeChildProcess.spawn("bash", [script, ...args], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${NodePath.join(fakes, "bin")}:${process.env.PATH}`,
      REAL_NODE: process.execPath,
      FAKE_DIR: fakes,
      TMPDIR: temp,
      GITTY_FLEET_LAN: NodePath.join(fakes, "fleet-lan.sh"),
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const exit = new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    },
  );
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.on("data", () => {
      if (stdout.includes("Stops at:")) resolve();
    });
    child.on("close", () => reject(new Error(`exited before it was ready: ${stderr}`)));
  });
  // Refusal cases never wait for readiness.
  ready.catch(() => {});
  return { child, exit, ready };
}

const read = ({ fakes }: Checkout, name: string) =>
  NodeFSP.readFile(NodePath.join(fakes, name), "utf8").catch(() => "");

const forwarderCalls = async (checkout: Checkout) =>
  (await read(checkout, "forwarder-argv"))
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" ")[0]);

const serverStopped = ({ fakes }: Checkout) =>
  NodeFSP.access(NodePath.join(fakes, "server-stopped")).then(
    () => true,
    () => false,
  );

async function withCheckout(
  run: (checkout: Checkout) => Promise<void>,
  options?: { built?: boolean },
) {
  const checkout = await makeCheckout(options);
  try {
    await run(checkout);
  } finally {
    await NodeFSP.rm(checkout.root, { recursive: true, force: true });
  }
}

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("lan-copy.sh", () => {
  it("serves a scratch home, prints how to reach it, and stops the server with the forwarder", () =>
    withCheckout(async (checkout) => {
      const run = start(checkout, {
        env: {
          T3CODE_HOME: "/nowhere",
          T3CODE_PORT: "3773",
          T3CODE_HOST: "0.0.0.0",
          T3CODE_LAN: "true",
          T3CODE_TAILSCALE_SERVE: "true",
          VITE_DEV_SERVER_URL: "http://127.0.0.1:5733",
        },
      });
      await run.ready;
      const serve = JSON.parse(await read(checkout, "serve.json"));
      process.kill(Number(await read(checkout, "forwarder-pid")));
      const { code, stdout, stderr } = await run.exit;

      expect(code, stderr).toBe(0);
      expect(serve.env).toEqual({ T3CODE_LAN: "false" });
      expect(NodePath.dirname(serve.home)).toBe(checkout.temp);
      expect((await NodeFSP.stat(serve.home)).isDirectory()).toBe(true);
      expect(await read(checkout, "forwarder-argv")).toBe(
        `start --asked --port ${serve.port} --ttl-hours 4 --login-code see-pairing-link --json\n`,
      );
      expect(await read(checkout, "forwarder-cwd")).toBe(`${checkout.checkout}\n`);
      expect(stdout).toContain(`LAN address:  ${LAN_URL}\n`);
      expect(stdout).toContain(`Pairing link: ${LAN_URL}pair#token=${CODE}\n`);
      expect(stdout).toContain(`Stops at:     ${STOPS_AT}\n`);
      expect(stdout + stderr).not.toContain("STARTUPCODE");
      expect(await read(checkout, "node-argv")).not.toContain(CODE);
      expect(await serverStopped(checkout)).toBe(true);
    }));

  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)("stops the forwarder and the server on %s", (signal, status) =>
    withCheckout(async (checkout) => {
      const run = start(checkout);
      await run.ready;
      run.child.kill(signal);
      const { code, stderr } = await run.exit;

      expect(code, stderr).toBe(status);
      expect(await forwarderCalls(checkout)).toEqual(["start", "stop"]);
      expect(await serverStopped(checkout)).toBe(true);
    }),
  );

  it("stops the forwarder and fails when the server exits first", () =>
    withCheckout(async (checkout) => {
      const run = start(checkout);
      await run.ready;
      process.kill(JSON.parse(await read(checkout, "serve.json")).pid, "SIGKILL");
      const { code, stderr } = await run.exit;

      expect(code, stderr).toBe(1);
      expect(stderr).toContain("the scratch server exited");
      expect(await forwarderCalls(checkout)).toEqual(["start", "stop"]);
    }));

  it("fails without a forwarder when the server exits before it answers", () =>
    withCheckout(async (checkout) => {
      const { code, stderr } = await start(checkout, { env: { FAKE_SERVER: "crash" } }).exit;

      expect(code, stderr).toBe(1);
      expect(stderr).toContain("exited before it answered");
      expect(await forwarderCalls(checkout)).toEqual([]);
    }));

  it("gives the server 60 seconds to answer, then stops it", () =>
    withCheckout(async (checkout) => {
      await NodeFSP.writeFile(NodePath.join(checkout.fakes, "bin/date"), fakeDate, {
        mode: 0o755,
      });
      await NodeFSP.writeFile(NodePath.join(checkout.fakes, "clock"), "1000\n1059\n1060\n1061\n");
      const { code, stderr } = await start(checkout, { env: { FAKE_SERVER: "never-ready" } }).exit;

      expect(code, stderr).toBe(1);
      expect(stderr).toContain("did not answer within 60 seconds");
      const probes = (await read(checkout, "node-argv")).match(/\.well-known\/t3\/environment/g);
      expect(probes).toHaveLength(2);
      expect(await forwarderCalls(checkout)).toEqual([]);
    }));

  it.each([
    ["while waiting for the server", { FAKE_SERVER: "interrupted" }, []],
    ["while the forwarder starts", { FAKE_FORWARDER: "interrupt" }, ["start", "stop"]],
  ])("leaves nothing running when terminated %s", (_, env, calls) =>
    withCheckout(async (checkout) => {
      const { code, stderr } = await start(checkout, { env }).exit;

      expect(code, stderr).toBe(143);
      expect(await forwarderCalls(checkout)).toEqual(calls);
      expect(await serverStopped(checkout)).toBe(true);
    }),
  );

  it("passes on a forwarder refusal without stopping the copy that is already running", () =>
    withCheckout(async (checkout) => {
      const { code, stderr } = await start(checkout, { env: { FAKE_FORWARDER: "refuse" } }).exit;

      expect(code, stderr).toBe(5);
      expect(stderr).toContain("fleet-lan: a copy of demo is already running; stop it first");
      expect(await forwarderCalls(checkout)).toEqual(["start"]);
      expect(await serverStopped(checkout)).toBe(true);
    }));

  it("stops both when no pairing link can be made", () =>
    withCheckout(async (checkout) => {
      const { code, stderr } = await start(checkout, { env: { FAKE_PAIRING: "fail" } }).exit;

      expect(code, stderr).toBe(1);
      expect(stderr).toContain("could not create a pairing link");
      expect(await forwarderCalls(checkout)).toEqual(["start", "stop"]);
      expect(await serverStopped(checkout)).toBe(true);
    }));

  it("refuses without a built server and names the build command", () =>
    withCheckout(
      async (checkout) => {
        const { code, stderr } = await start(checkout).exit;

        expect(code, stderr).toBe(2);
        expect(stderr).toContain("mise exec -- vp run --filter t3 build");
        expect(await read(checkout, "node-argv")).toBe("");
      },
      { built: false },
    ));

  it("uses the newest installed forwarder and the requested lifetime", () =>
    withCheckout(async (checkout) => {
      const config = NodePath.join(checkout.root, "claude");
      for (const version of ["1.9.0", "1.13.0"]) {
        const scripts = NodePath.join(config, "plugins/cache/cc-plugins/gitty", version, "scripts");
        await NodeFSP.mkdir(scripts, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(scripts, "fleet-lan.sh"),
          version === "1.13.0" ? fakeForwarder : "exit 64\n",
        );
      }
      const run = start(checkout, {
        env: { GITTY_FLEET_LAN: "", CLAUDE_CONFIG_DIR: config },
        args: ["--ttl-hours", "9"],
      });
      await run.ready;
      run.child.kill("SIGTERM");
      await run.exit;

      expect(await read(checkout, "forwarder-argv")).toContain("--ttl-hours 9 ");
    }));

  it.each([
    ["no forwarder is installed", { GITTY_FLEET_LAN: "" }, [], "fleet-lan.sh was not found"],
    ["GITTY_FLEET_LAN names no file", { GITTY_FLEET_LAN: "/nowhere" }, [], "was not found"],
    ["--ttl-hours has no value", {}, ["--ttl-hours"], "--ttl-hours needs a value"],
    ["an argument is unknown", {}, ["--lan"], "usage:"],
  ])("refuses when %s", (_, env, args, message) =>
    withCheckout(async (checkout) => {
      const { code, stderr } = await start(checkout, {
        env: { CLAUDE_CONFIG_DIR: NodePath.join(checkout.root, "empty"), ...env },
        args,
      }).exit;

      expect(code, stderr).toBe(2);
      expect(stderr).toContain(message);
      expect(await read(checkout, "node-argv")).toBe("");
    }),
  );
});
