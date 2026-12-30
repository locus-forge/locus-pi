export class TestReviewer {
  constructor(agent) {
    this.agent = agent;
  }

  run({ task }) {
    return this.agent(
      `Review the test coverage of the change. Read the affected behavior and the assertions that exercise it.
Identify a realistic regression that would escape the tests and describe the smallest check that would catch it.
If coverage is adequate, cite the relevant assertions. Distinguish inspection from execution.
Return text only and leave the project unchanged.

Task:
${task}`,
      { label: "tests", title: "Review test coverage" },
    );
  }
}
