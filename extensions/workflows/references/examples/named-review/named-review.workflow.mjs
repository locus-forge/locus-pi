import { ContractReviewer } from "./contract-reviewer.mjs";
import { TestReviewer } from "./test-reviewer.mjs";

export const meta = {
  name: "named-review",
  description: "Review caller compatibility and test coverage in parallel.",
  identityCoverage: "entry-only",
};

export default async function run({ agent, parallel }, input) {
  const contracts = new ContractReviewer(agent);
  const tests = new TestReviewer(agent);
  const task = input?.trim() ? input : "Review the current working tree changes.";

  const [contractReport, testReport] = await parallel([() => contracts.run({ task }), () => tests.run({ task })]);
  return `## Caller compatibility\n\n${contractReport}\n\n## Test coverage\n\n${testReport}`;
}
