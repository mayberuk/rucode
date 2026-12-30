// oxlint-disable effecttsgo/node-builtin-import -- Vitest loads reporters outside any Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { JUnitReporter } from "vite-plus/test/node";

/** Below the package's folder, where git and the stored test tasks' inputs both ignore it. */
export const testResultsDirectory = "node_modules/.vite/test-results";

const root = NodePath.resolve(import.meta.dirname, "../..");
const repositoryPath = ({ filepath }: { filepath: string }) =>
  NodePath.relative(root, filepath).replaceAll("\\", "/");

export default class TestResultsReporter extends JUnitReporter {
  constructor() {
    super({
      includeConsoleOutput: false,
      suiteNameTemplate: repositoryPath,
      classnameTemplate: repositoryPath,
      // Random so that parallel test processes never share a file.
      outputFile: NodePath.join(
        process.cwd(),
        testResultsDirectory,
        `${NodeCrypto.randomBytes(16).toString("hex")}.junit.xml`,
      ),
    });
  }
}
