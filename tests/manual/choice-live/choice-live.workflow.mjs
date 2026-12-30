export const meta = { name: "choice-live", profile: "standard" };

export default async function run({ agent }, input) {
  return await agent(
    `Classify the following check report. Choose accept if all required checks passed, revise if any check failed, or blocked if evidence is missing. Report: ${input}`,
    {
      label: "classify",
      modelRole: "test",
      requireModelRole: true,
      choice: ["accept", "revise", "blocked"],
      maxTurns: 1,
      maxToolCalls: 1,
      timeoutMs: 60000,
    },
  );
}
