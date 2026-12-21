import { expect, it } from "vite-plus/test";

import { parseCommandView, summarizeCommandExecution } from "./registry.ts";

it("summarizes iter8 rounds without decoding output", () => {
  const command = "iter8 rounds --json";
  const output = '{"rounds":[{"id":"R95"}]}';
  expect(summarizeCommandExecution({ command, output, exitCode: 0, running: false })).toStrictEqual(
    {
      view: "mcp-gateway.call",
      subject: "iter8 rounds",
      chips: [],
      discovery: { program: "iter8", verb: "rounds" },
    },
  );
  expect(parseCommandView(command, output)).toBeUndefined();
});
