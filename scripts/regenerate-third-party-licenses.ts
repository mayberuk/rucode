// oxlint-disable effecttsgo/node-builtin-import -- This is a build-time filesystem script.

import * as NodePath from "node:path";

import { regenerateThirdPartyLicenses } from "./lib/third-party-licenses.ts";

const [recordFile, outputFile] = process.argv.slice(2);
if (!recordFile || !outputFile) {
  throw new Error("Usage: regenerate-third-party-licenses.ts <inputs-file> <output-file>");
}

await regenerateThirdPartyLicenses(NodePath.resolve(recordFile), NodePath.resolve(outputFile));
