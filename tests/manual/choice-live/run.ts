/** Explicit CLI only. The headless test host supplies Pi's UI context. All child inference uses the real SDK. */
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import * as sdk from "@earendil-works/pi-coding-agent";
import {
  createAgentSdkSessionExecutor,
  type SdkAgentSessionLike,
} from "../../../extensions/_shared/agent-runtime/agent-sdk-host.js";
import { parseModelSelector } from "../../../extensions/_shared/model/workflow-model-resolve.js";
import { readWorkflowRunJournalState } from "../../../extensions/workflows/runtime/workflow-journal.js";
import { runWorkflowScript } from "../../../extensions/workflows/runtime/workflow-runner.js";
import { createHarness } from "../../test-harness.js";

const cases = [
  ["accept", "Both required checks ran. Build passed. Tests passed."],
  ["revise", "Both required checks ran. Build passed. Tests failed with two assertion errors."],
  ["blocked", "The report is missing. No check results are available."],
] as const;

class LiveTestFailure extends Error {}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new LiveTestFailure(message);
}

export async function selectTestModel(root: string, args: string[]) {
  const { values } = parseArgs({ args, options: { model: { type: "string", default: "openai/gpt-6-luna" } } });
  const selector = values.model;
  const selected = parseModelSelector(selector);
  check(selected && !selected.thinking, "Use --model provider/id.");
  if (selected.provider === "openai")
    check(process.env.OPENAI_API_KEY?.trim(), "Set OPENAI_API_KEY to run the live OpenAI tests.");

  const modelRuntime = await sdk.ModelRuntime.create({
    authPath: join(root, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(root, "models.json"),
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  const registered = modelRuntime.getModel(selected.provider, selected.id);
  check(
    registered && selector === `${registered.provider}/${registered.id}`,
    "Unknown Pi model. Use an installed provider/id.",
  );
  const model = { ...registered };
  const auth = await modelRuntime.getAuth(model);
  check(auth?.auth.apiKey, "Set the selected provider's API key in the environment.");
  if (selected.provider === "openai")
    check(auth.auth.apiKey === process.env.OPENAI_API_KEY, "Pi did not select OPENAI_API_KEY.");

  return { selector, model, modelRuntime };
}

async function run(root: string) {
  const { selector, model, modelRuntime } = await selectTestModel(root, process.argv.slice(2));
  const workflowDir = join(root, ".locus-pi", "workflows");
  const roles = join(root, ".pi", "model-roles");
  mkdirSync(workflowDir, { recursive: true });
  mkdirSync(roles, { recursive: true });
  copyFileSync(new URL("./choice-live.workflow.mjs", import.meta.url), join(workflowDir, "choice-live.workflow.mjs"));
  writeFileSync(join(roles, "config.json"), JSON.stringify({ version: 1, roles: { test: selector } }));

  const settingsManager = sdk.SettingsManager.inMemory({ retry: { enabled: false }, cacheWarming: "off" });
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd: root,
    agentDir: root,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: "Classify the provided synthetic report using only workflow_return.",
  });
  await resourceLoader.reload();
  const { pi, ctx } = createHarness(root, { mode: "print", models: [model] });
  console.log(`Live Choice | test → ${selector} | ${cases.length} cases`);
  for (const [expected, input] of cases) {
    let turns = 0;
    const result = await runWorkflowScript({
      pi,
      ctx,
      name: "choice-live",
      input,
      signal: AbortSignal.timeout(90000),
      createExecutor: ({ live, ...options }) =>
        createAgentSdkSessionExecutor({
          ...options,
          ...(live && { live }),
          async createSession(request) {
            check(request.model === model, "The test role did not resolve to the requested model.");
            const { session } = await sdk.createAgentSession({
              cwd: root,
              agentDir: root,
              modelRuntime,
              model,
              settingsManager,
              resourceLoader,
              sessionManager: sdk.SessionManager.inMemory(root),
              noTools: "all",
              tools: ["workflow_return"],
              customTools: request.customTools as unknown as NonNullable<sdk.CreateAgentSessionOptions["customTools"]>,
            });
            const active = session.getActiveToolNames();
            if (active.length !== 1 || active[0] !== "workflow_return") {
              session.dispose();
              throw new LiveTestFailure("Unexpected tool access in the live test session.");
            }
            session.subscribe((event) => {
              if (event.type === "turn_start") turns++;
            });
            return { session: session as unknown as SdkAgentSessionLike, hostVersion: sdk.VERSION };
          },
        }),
    });
    const { lines, diagnostics } = readWorkflowRunJournalState(root, result.runId);
    const ends = lines.filter((l) => l.kind === "agent_end");
    const decisions = lines.filter((l) => l.choiceDecision);
    const end = ends[0];
    const decision = decisions[0];
    check(result.ok, `${expected}: workflow failed (${end?.failureCause ?? "no completed child"}).`);
    check(
      !diagnostics.length && ends.length === 1 && end?.status === "completed" && end.callId && end.childSessionId,
      `${expected}: invalid child evidence.`,
    );
    check(
      end.executedModel === selector &&
        end.modelRole === "test" &&
        !end.modelRoleFallback &&
        end.usage &&
        end.usage.totalTokens > 0,
      `${expected}: missing model or usage evidence.`,
    );
    check(
      turns === 1 &&
        end.outputAcceptance?.source === "tool" &&
        end.outputAcceptance.toolName === "workflow_return" &&
        end.outputAcceptance.attempts === 1,
      `${expected}: expected one turn and one submission.`,
    );
    check(
      decisions.length === 1 &&
        decision?.callId === end.callId &&
        decision.choiceDecision?.source === "validated" &&
        decision.choiceDecision.value === expected &&
        result.result === expected,
      `${expected}: expected a validated matching choice.`,
    );
    console.log(`PASS ${expected} | ${turns} turn | ${end.usage.totalTokens} tokens | ${result.runId} | ${end.callId}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "locus-choice-live-")));
  try {
    await run(root);
  } catch (error) {
    // Raw provider diagnostics can contain credentials or request content.
    console.error(
      error instanceof LiveTestFailure
        ? error.message
        : "Live test failed. Check Pi, the model selector and credentials.",
    );
    process.exitCode = 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
