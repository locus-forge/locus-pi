import {
  checkConsumerAudit,
  consumerAuditLevel,
  evaluateConsumerAuditBaseline,
} from "./lib/release-consumer-audit.mjs";
import { verifyConsumerGlobs } from "./lib/release-consumer-globs.mjs";
import { verifyConsumerTransport } from "./lib/release-consumer-transport.mjs";
import { verifyConsumerWorkflowScenario } from "./lib/release-consumer-workflow.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const USAGE = "usage: node scripts/release-consumer-smoke.mjs <candidate-directory> [--pi-version <semver>]";
const SEMVER_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/u;
export const PI_PACKAGES = [
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
];
export const CONSUMER_LOADING_PROFILES = ["full", "workflows-only", "workflows-with-skills", "agents-only"];

/**
 * Parse CLI arguments for `release-consumer-smoke.mjs` and resolve the Pi version + install graphs.
 * @param {string[]} argv
 * @param {{ devDependencies?: Record<string, string>, overrides?: Record<string, unknown> }} repositoryManifest
 */
export function parseConsumerSmokeArgs(argv, repositoryManifest) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: { "pi-version": { type: "string" } },
    });
  } catch (error) {
    throw new Error(`${USAGE} (${error instanceof Error ? error.message : String(error)})`);
  }
  const [candidateDirectory, ...extra] = parsed.positionals;
  if (!candidateDirectory || extra.length > 0) throw new Error(USAGE);

  const piPins = PI_PACKAGES.map((name) => repositoryManifest.devDependencies?.[name]);
  const pinnedPiVersion = piPins[0];
  if (!pinnedPiVersion || piPins.some((pin) => pin !== pinnedPiVersion || !/^\d+\.\d+\.\d+$/u.test(pin))) {
    throw new Error("Pi development dependencies must have one exact version");
  }

  const requestedPiVersion = parsed.values["pi-version"];
  if (requestedPiVersion !== undefined && !SEMVER_PATTERN.test(requestedPiVersion)) {
    throw new Error(`Invalid --pi-version "${requestedPiVersion}": expected an exact semver like 1.8.0`);
  }
  const piVersion = requestedPiVersion ?? pinnedPiVersion;
  const piVersionOverridden = piVersion !== pinnedPiVersion;
  const graphs = repositoryManifest.overrides && !piVersionOverridden ? ["standard", "root-overrides"] : ["standard"];

  return { candidateDirectory, piVersion, pinnedPiVersion, piVersionOverridden, graphs };
}

/**
 * Resolve selective package loading expectations for one consumer profile.
 * @param {string} profile
 * @param {string[]} allExtensions
 * @param {string[]} allSkills
 */
export function resolveConsumerLoadingProfile(profile, allExtensions, allSkills) {
  if (profile === "full") {
    return {
      entries: allExtensions,
      includeSkills: true,
      expectedIds: allExtensions.map((entry) => entry.split("/")[2]).sort(),
      expectedSkills: [...allSkills].sort(),
      verifyWorkflows: true,
    };
  }
  if (profile === "workflows-only" || profile === "workflows-with-skills") {
    const entries = ["./extensions/workflows/index.ts"];
    return {
      entries,
      includeSkills: profile === "workflows-with-skills",
      expectedIds: ["workflows"],
      expectedSkills: profile === "workflows-with-skills" ? [...allSkills].sort() : [],
      verifyWorkflows: true,
    };
  }
  if (profile === "agents-only") {
    return {
      entries: ["./extensions/agents/index.ts"],
      includeSkills: false,
      expectedIds: ["agents"],
      expectedSkills: [],
      verifyWorkflows: false,
    };
  }
  throw new Error(`Unknown consumer loading profile: ${profile}`);
}

/** @param {string} directory @returns {Record<string, string>} */
export function workflowFileHashes(directory) {
  /** @type {[string, string][]} */
  const entries = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const filename = path.join(entry.parentPath, entry.name);
      return [
        path.relative(directory, filename).split(path.sep).join("/"),
        createHash("sha256").update(readFileSync(filename)).digest("hex"),
      ];
    });
  return Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right)));
}

/** @param {string} packageRoot @param {{ workflows: { name: string, namespace: string }[], workflowFiles: Record<string, string> }} expected @param {string} projectRoot */
export async function verifyInstalledWorkflows(packageRoot, expected, projectRoot) {
  const piRequire = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const { createJiti } = piRequire("jiti");
  const jiti = createJiti(import.meta.url);
  const { packagedExamplesDir, packagedWorkflowNames, resolveWorkflowTarget } = await jiti.import(
    path.join(packageRoot, "extensions/workflows/runtime/workflow-discovery.ts"),
  );
  const { buildWorkflowCatalogModel } = await jiti.import(
    path.join(packageRoot, "extensions/workflows/catalog/workflow-catalog.ts"),
  );
  const { copyWorkflowNamespace } = await jiti.import(
    path.join(packageRoot, "extensions/workflows/catalog/workflow-copy.ts"),
  );
  const examplesRoot = path.join(packageRoot, "examples/workflows");
  assert.equal(packagedExamplesDir(), examplesRoot + path.sep, "Installed discovery must use root examples/workflows");
  assert.equal(
    existsSync(path.join(packageRoot, "extensions/workflows/examples")),
    false,
    "Old executable examples must be absent",
  );
  assert.deepEqual(
    packagedWorkflowNames().sort(),
    expected.workflows.map(({ name }) => name).sort(),
    "Installed workflow names differ from checked source",
  );
  assert.deepEqual(
    workflowFileHashes(examplesRoot),
    expected.workflowFiles,
    "Installed workflow bytes differ from checked source",
  );
  const catalog = buildWorkflowCatalogModel(projectRoot, projectRoot);
  assert.deepEqual(
    catalog.current.map((/** @type {{ name: string }} */ { name }) => name).sort(),
    expected.workflows.map(({ name }) => name).sort(),
    "Installed catalog must expose every runnable workflow",
  );
  for (const { name, namespace } of expected.workflows) {
    const target = resolveWorkflowTarget({ name }, projectRoot, projectRoot);
    assert.equal(target.source, "package", name);
    assert.equal(target.path, path.join(examplesRoot, namespace, name.split("/").at(-1) + ".workflow.mjs"), name);
    const workflow = await import(pathToFileURL(target.path).href);
    assert.equal(typeof workflow.default, "function", name);
    assert.equal(workflow.meta.name, name);
  }
  for (const namespace of new Set(expected.workflows.map(({ namespace }) => namespace))) {
    const workflows = expected.workflows.filter((entry) => entry.namespace === namespace);
    const selectedName = workflows.at(-1)?.name;
    const namespaceFiles = workflowFileHashes(path.join(examplesRoot, namespace));
    for (const destination of ["project", "personal"]) {
      const copyProjectRoot = destination === "project" ? projectRoot : path.join(projectRoot, "user-copy-probe");
      mkdirSync(copyProjectRoot, { recursive: true });
      const selected = buildWorkflowCatalogModel(copyProjectRoot, copyProjectRoot).current.find(
        (/** @type {{ name: string }} */ { name }) => name === selectedName,
      );
      assert.equal(selected.source, "package", "Copy must start from the installed Package namespace");
      const copied = copyWorkflowNamespace(selected, destination, copyProjectRoot, copyProjectRoot);
      assert.equal(copied.status, "copied", namespace + " -> " + destination);
      assert.deepEqual(
        workflowFileHashes(copied.destinationPath),
        namespaceFiles,
        "Namespace copy must preserve every file: " + namespace,
      );
      for (const { name } of workflows) {
        const target = resolveWorkflowTarget({ name }, copyProjectRoot, copyProjectRoot);
        assert.equal(target.source, destination, name);
        assert.equal(
          resolveWorkflowTarget({ name }, projectRoot, projectRoot).source,
          "project",
          "Project copy must retain precedence over User: " + name,
        );
        assert.equal(path.dirname(target.path), copied.destinationPath, name);
      }
      if (!workflows.some(({ name }) => name === namespace)) {
        assert.throws(
          () => resolveWorkflowTarget({ name: namespace }, copyProjectRoot, copyProjectRoot),
          /group-only/,
          "Copy must not invent a runnable root",
        );
      }
    }
  }
  console.log(
    "Verified " + expected.workflows.length + " installed workflows and complete Project/User namespace copies",
  );
}

async function main() {
  const repositoryManifest = JSON.parse(readFileSync("package.json", "utf8"));
  const options = parseConsumerSmokeArgs(process.argv.slice(2), repositoryManifest);
  const { candidateDirectory, piVersion, pinnedPiVersion, piVersionOverridden, graphs } = options;
  const evidence = JSON.parse(readFileSync(path.join(candidateDirectory, "candidate.json"), "utf8"));
  const tarball = path.resolve(candidateDirectory, evidence.filename);
  const expectedContract = {
    workflows: JSON.parse(readFileSync("dist/public-catalogs.json", "utf8")).workflows,
    workflowFiles: workflowFileHashes("examples/workflows"),
    extensions: repositoryManifest.pi.extensions,
    skillRoots: repositoryManifest.pi.skills,
    skills: repositoryManifest.pi.skills
      .flatMap((/** @type {string} */ root) =>
        readdirSync(path.resolve(root), { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && existsSync(path.resolve(root, entry.name, "SKILL.md")))
          .map((entry) => entry.name),
      )
      .sort(),
  };

  const temporaryRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "locus-pi-release-consumer-")));
  const home = path.join(temporaryRoot, "home");
  const safeEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/(?:TOKEN|AUTH|PASSWORD|SECRET|API_KEY|^PI_|^npm_config_|^NODE_PATH$|^NODE_OPTIONS$)/iu.test(key),
    ),
  );
  Object.assign(safeEnv, {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, "config"),
    NPM_CONFIG_USERCONFIG: path.join(temporaryRoot, "empty-npmrc"),
    NPM_CONFIG_GLOBALCONFIG: path.join(temporaryRoot, "empty-global-npmrc"),
    NPM_CONFIG_CACHE: path.join(temporaryRoot, "npm-cache"),
  });

  /** @type {Record<string, unknown>} */
  let graphState = {};
  /** @param {Record<string, unknown>} update */
  const recordGraph = (update) => {
    Object.assign(graphState, update);
    writeFileSync(
      path.join(candidateDirectory, `consumer-${String(graphState.graph)}.json`),
      JSON.stringify(graphState, null, 2) + "\n",
    );
  };
  /** @param {string} label @param {import("node:child_process").SpawnSyncReturns<string>} result */
  const recordCommand = (label, result) => {
    const prefix = path.join(candidateDirectory, `${String(graphState.graph)}-${label}`);
    writeFileSync(prefix + ".stdout", result.stdout ?? "");
    writeFileSync(prefix + ".stderr", result.stderr ?? "");
    writeFileSync(
      prefix + ".json",
      JSON.stringify({ status: result.status, signal: result.signal, error: result.error?.message ?? null }, null, 2) +
        "\n",
    );
  };
  try {
    for (const graph of graphs) {
      const auditPolicy = {
        mode: piVersionOverridden ? "advisory-non-baseline" : "enforced",
        enforced: !piVersionOverridden,
        level: consumerAuditLevel(graph),
        piVersion,
        pinnedPiVersion,
      };
      graphState = { graph, piVersion, pinnedPiVersion, piVersionOverridden, auditPolicy };
      recordGraph({ phase: "install", status: "running" });
      const consumerRoot = path.join(temporaryRoot, graph);
      mkdirSync(consumerRoot, { recursive: true });
      mkdirSync(home, { recursive: true });
      writeFileSync(
        path.join(consumerRoot, "package.json"),
        JSON.stringify({
          private: true,
          type: "module",
          ...(graph === "root-overrides" ? { overrides: repositoryManifest.overrides } : {}),
        }),
      );
      execFileSync(
        "npm",
        [
          "install",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          "--save-exact",
          tarball,
          ...PI_PACKAGES.map((name) => `${name}@${piVersion}`),
        ],
        { cwd: consumerRoot, env: safeEnv, stdio: "inherit" },
      );
      recordGraph({ phase: "full-audit" });
      const auditArgs = ["audit", "--json", `--audit-level=${consumerAuditLevel(graph)}`];
      /** @type {import("node:child_process").SpawnSyncOptionsWithStringEncoding} */
      const auditOptions = { cwd: consumerRoot, env: safeEnv, encoding: "utf8" };
      const auditProcess = spawnSync("npm", auditArgs, auditOptions);
      recordCommand("audit-full", auditProcess);
      if (auditProcess.error) throw auditProcess.error;
      const audit = checkConsumerAudit(graph, auditProcess.stdout, auditProcess.status, {
        enforce: !piVersionOverridden,
      });
      const auditSummary = evaluateConsumerAuditBaseline(graph, audit, auditProcess.status);
      recordGraph({ audit, auditSummary, phase: "production-audit" });
      const productionAuditProcess = spawnSync("npm", [...auditArgs, "--omit=dev"], auditOptions);
      recordCommand("audit-production", productionAuditProcess);
      if (productionAuditProcess.error) throw productionAuditProcess.error;
      const productionAudit = checkConsumerAudit(graph, productionAuditProcess.stdout, productionAuditProcess.status, {
        enforce: !piVersionOverridden,
      });
      const productionAuditSummary = evaluateConsumerAuditBaseline(
        graph,
        productionAudit,
        productionAuditProcess.status,
      );
      recordGraph({ productionAudit, productionAuditSummary });
      assert.deepEqual(
        productionAudit.vulnerabilities,
        audit.vulnerabilities,
        "Consumer dependencies are production dependencies. Audit graphs must agree.",
      );
      recordGraph({ phase: "glob-contracts" });
      const globs = await verifyConsumerGlobs(consumerRoot);
      recordGraph({ globs, phase: "http-transport" });
      const transport = await verifyConsumerTransport(consumerRoot, safeEnv, graph, path.resolve(candidateDirectory));
      recordGraph({ transport, phase: "loading-profiles" });
      const probe = `import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { DefaultResourceLoader, SettingsManager, VERSION } from "@earendil-works/pi-coding-agent";
const profile = process.argv[2];
const expectedContract = JSON.parse(process.argv[3]);
const packageRoot = path.join(process.cwd(), "node_modules", ...process.env.PACKAGE_NAME.split("/"));
const manifest = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
if (JSON.stringify(manifest.pi.extensions) !== JSON.stringify(expectedContract.extensions)) throw new Error("Installed extension manifest differs from checked source");
if (JSON.stringify(manifest.pi.skills) !== JSON.stringify(expectedContract.skillRoots)) throw new Error("Installed skill roots differ from checked source");
${resolveConsumerLoadingProfile.toString()}
const spec = resolveConsumerLoadingProfile(profile, manifest.pi.extensions, expectedContract.skills);
const source = profile === "full" ? { source: packageRoot } : {
  source: packageRoot,
  extensions: spec.entries.map((entry) => entry.replace(/^\\.\\//u, "")),
  ...(spec.includeSkills ? {} : { skills: [] }),
};
const settingsManager = SettingsManager.inMemory({ packages: [source] });
const loader = new DefaultResourceLoader({ cwd: process.cwd(), agentDir: path.join(process.env.HOME, "agent"), settingsManager });
await loader.reload();
const loaded = loader.getExtensions();
if (loaded.errors.length) throw new Error(JSON.stringify(loaded.errors));
const ids = loaded.extensions.map((entry) => path.basename(path.dirname(entry.path))).sort();
if (JSON.stringify(ids) !== JSON.stringify(spec.expectedIds)) throw new Error("Wrong " + profile + " extensions: " + JSON.stringify(ids));
if (profile === "agents-only") {
  const agentsExt = loaded.extensions[0];
  assert(agentsExt?.tools?.has("spawn_agent"), "agents-only profile must register spawn_agent tool");
  assert(agentsExt?.commands?.has("agent"), "agents-only profile must register /agent command");
}
const installedSkills = manifest.pi.skills.flatMap((root) => readdirSync(path.join(packageRoot, root), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(path.join(packageRoot, root, entry.name, "SKILL.md")))
  .map((entry) => entry.name)).sort();
if (JSON.stringify(installedSkills) !== JSON.stringify(expectedContract.skills)) throw new Error("Installed skill tree differs from checked source");
const loadedSkills = loader.getSkills().skills
  .filter((skill) => skill.sourceInfo.origin === "package" && skill.sourceInfo.source === packageRoot)
  .map((skill) => skill.name).sort();
if (JSON.stringify(loadedSkills) !== JSON.stringify(spec.expectedSkills)) throw new Error("Wrong " + profile + " package skills: " + JSON.stringify(loadedSkills));
${workflowFileHashes.toString()}
${verifyInstalledWorkflows.toString()}
if (spec.verifyWorkflows) await verifyInstalledWorkflows(packageRoot, expectedContract, process.cwd());
rmSync(path.join(process.cwd(), ".locus-pi"), { recursive: true, force: true });
rmSync(path.join(process.env.HOME, ".locus-pi"), { recursive: true, force: true });
console.log("Pi " + VERSION + ": " + profile + " loaded " + ids.join(", ") + " with " + loadedSkills.length + " package skills");
`;
      writeFileSync(path.join(consumerRoot, "probe.mjs"), probe);
      safeEnv.PACKAGE_NAME = evidence.name;
      for (const profile of CONSUMER_LOADING_PROFILES) {
        execFileSync(process.execPath, ["probe.mjs", profile, JSON.stringify(expectedContract)], {
          cwd: consumerRoot,
          env: safeEnv,
          stdio: "inherit",
        });
      }
      recordGraph({ loadingProfiles: [...CONSUMER_LOADING_PROFILES], phase: "workflow-scenario" });
      const workflowScenario = await verifyConsumerWorkflowScenario(
        consumerRoot,
        safeEnv,
        graph,
        path.resolve(candidateDirectory),
        evidence.name,
      );
      recordGraph({ workflowScenario, phase: "complete", status: "passed" });
    }
  } catch (error) {
    recordGraph({ status: "failed", error: String(error instanceof Error ? (error.stack ?? error.message) : error) });
    throw error;
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
