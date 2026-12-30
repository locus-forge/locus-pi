import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aroundAll } from "vitest";

// Isolate files written outside mock projects, including by child processes.
// Only allocate on execution, so listing tests leaves no directories behind.
aroundAll(async (runSuite) => {
  const key = process.platform === "win32" ? "TEMP" : "TMPDIR";
  const previous = process.env[key];
  const root = mkdtempSync(join(tmpdir(), "pi-"));
  try {
    process.env[key] = root;
    await runSuite();
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
