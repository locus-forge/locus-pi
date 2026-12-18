export class ContractReviewer {
  constructor(agent) {
    this.agent = agent;
  }

  run({ task }) {
    return this.agent(
      `Review the change for compatibility with existing callers. Inspect the affected interfaces and trace their use.
Report each concrete break with a file location and an affected caller. State any gaps in the evidence.
If you found no break, say what you checked. Return text only and leave the project unchanged.

Task:
${task}`,
      { label: "contracts", title: "Review caller compatibility" },
    );
  }
}
