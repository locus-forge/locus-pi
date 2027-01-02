import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { buildWorkflowCatalogModel } from "../../../../extensions/workflows/catalog/workflow-catalog.js";
import {
  copyWorkflowNamespace,
  workflowCopyDestinations,
} from "../../../../extensions/workflows/catalog/workflow-copy.js";
import { resolveWorkflowTarget } from "../../../../extensions/workflows/runtime/workflow-discovery.js";

const roots: string[] = [];
const originalHome = process.env.HOME;

afterEach(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("workflow namespace copy", () => {
  it("copies a selected Package child as its complete editable Project namespace", () => {
    const { project } = temporaryEnvironment();
    const model = buildWorkflowCatalogModel(project, project);
    const selected = model.current.find((row) => row.name === "post-code-review/necessity")!;

    const result = copyWorkflowNamespace(selected, "project", project, project);

    expect(result).toMatchObject({ status: "copied", destination: "project", rootName: "post-code-review" });
    const destination = path.join(project, ".locus-pi", "workflows", "post-code-review");
    expect(existsSync(path.join(destination, "post-code-review.workflow.mjs"))).toBe(true);
    expect(existsSync(path.join(destination, "necessity.workflow.mjs"))).toBe(true);
    expect(existsSync(path.join(destination, "README.md"))).toBe(true);
    expect(existsSync(path.join(destination, "post-code-review-pipeline.svg"))).toBe(true);
    expect(resolveWorkflowTarget({ name: "post-code-review" }, project, project).source).toBe("project");
    expect(resolveWorkflowTarget({ name: "post-code-review/necessity" }, project, project).source).toBe("project");
  });

  it.each(["folder", "flat"] as const)("refuses an existing Project %s namespace without changing it", (shape) => {
    const { project } = temporaryEnvironment();
    const selected = buildWorkflowCatalogModel(project, project).current.find((row) => row.name === "live-smoke")!;
    const catalog = path.join(project, ".locus-pi", "workflows");
    mkdirSync(catalog, { recursive: true });
    const conflict =
      shape === "folder" ? path.join(catalog, "live-smoke") : path.join(catalog, "live-smoke.workflow.mjs");
    if (shape === "folder") {
      mkdirSync(conflict);
      writeFileSync(path.join(conflict, "keep.txt"), "keep folder\n", "utf8");
    } else {
      writeFileSync(conflict, "keep flat\n", "utf8");
    }

    const result = copyWorkflowNamespace(selected, "project", project, project);

    expect(result).toMatchObject({ status: "exists", conflictPath: conflict, rootName: "live-smoke" });
    expect(
      shape === "folder" ? readFileSync(path.join(conflict, "keep.txt"), "utf8") : readFileSync(conflict, "utf8"),
    ).toContain(`keep ${shape}`);
  });

  it("copies a group-only Package namespace without inventing a runnable root", () => {
    const { project } = temporaryEnvironment();
    const selected = buildWorkflowCatalogModel(project, project).current.find((row) => row.name === "task/plan")!;

    const result = copyWorkflowNamespace(selected, "project", project, project);

    expect(result).toMatchObject({ status: "copied", destination: "project", rootName: "task" });
    const destination = path.join(project, ".locus-pi", "workflows", "task");
    expect(existsSync(path.join(destination, "task.workflow.mjs"))).toBe(false);
    expect(existsSync(path.join(destination, "draft.workflow.mjs"))).toBe(true);
    expect(existsSync(path.join(destination, "plan.workflow.mjs"))).toBe(true);
    expect(resolveWorkflowTarget({ name: "task/plan" }, project, project).source).toBe("project");
    expect(resolveWorkflowTarget({ name: "task/draft" }, project, project).source).toBe("project");
    expect(() => resolveWorkflowTarget({ name: "task" }, project, project)).toThrow(/group-only/u);
  });

  it("runs the same Package workflow from Package and from its copied User namespace", async () => {
    const { project } = temporaryEnvironment();
    const selected = buildWorkflowCatalogModel(project, project).current.find((row) => row.name === "live-smoke")!;
    const packageTarget = resolveWorkflowTarget({ name: "live-smoke" }, project, project);
    expect(packageTarget.source).toBe("package");

    const result = copyWorkflowNamespace(selected, "personal", project, project);
    expect(result).toMatchObject({ status: "copied", destination: "personal", rootName: "live-smoke" });
    const personalTarget = resolveWorkflowTarget({ name: "live-smoke" }, project, project);
    expect(personalTarget.source).toBe("personal");

    const packageResult = await runLiveSmoke(packageTarget.path, "package");
    const personalResult = await runLiveSmoke(personalTarget.path, "personal");
    expect(packageResult).toEqual({
      topic: "copy proof",
      ok: true,
      notes: {
        first: "package:list cwd entries 1 inspected the directory",
        second: "package:list cwd entries 2 inspected the directory",
      },
    });
    expect(personalResult).toEqual({
      topic: "copy proof",
      ok: true,
      notes: {
        first: "personal:list cwd entries 1 inspected the directory",
        second: "personal:list cwd entries 2 inspected the directory",
      },
    });
  });

  it.each([
    ["project", "personal"],
    ["personal", "project"],
  ] as const)("materializes a confined %s symlink when copying to %s", (source, destination) => {
    const { project, home } = temporaryEnvironment();
    const sourceRoot = source === "project" ? project : home;
    const namespace = path.join(sourceRoot, ".locus-pi", "workflows", "alpha");
    const resource = path.join(namespace, "resources", "alpha-source.mjs");
    mkdirSync(path.dirname(resource), { recursive: true });
    writeFileSync(
      resource,
      'export const meta={name:"alpha",description:"Alpha workflow"}; export default async()=>"alpha";\n',
      "utf8",
    );
    symlinkSync(resource, path.join(namespace, "alpha.workflow.mjs"));
    const selected = buildWorkflowCatalogModel(project, project).current.find((row) => row.name === "alpha")!;
    expect(selected.source).toBe(source);

    const result = copyWorkflowNamespace(selected, destination, project, project);

    expect(result.status).toBe("copied");
    const destinationRoot = destination === "project" ? project : home;
    const copiedEntry = path.join(destinationRoot, ".locus-pi", "workflows", "alpha", "alpha.workflow.mjs");
    expect(lstatSync(copiedEntry).isFile()).toBe(true);
    expect(lstatSync(copiedEntry).isSymbolicLink()).toBe(false);
    const verificationProject =
      destination === "personal" ? mkdtempSync(path.join(tmpdir(), "workflow-copy-verification-")) : project;
    if (verificationProject !== project) roots.push(verificationProject);
    expect(resolveWorkflowTarget({ name: "alpha" }, verificationProject, verificationProject).source).toBe(destination);
  });

  it("rejects a namespace resource symlink that escapes the namespace", () => {
    const { project, home } = temporaryEnvironment();
    const namespace = path.join(project, ".locus-pi", "workflows", "alpha");
    mkdirSync(path.join(namespace, "resources"), { recursive: true });
    writeFileSync(
      path.join(namespace, "alpha.workflow.mjs"),
      'export const meta={name:"alpha",description:"Alpha workflow"}; export default async()=>"alpha";\n',
      "utf8",
    );
    const outside = path.join(project, "outside.txt");
    writeFileSync(outside, "private\n", "utf8");
    symlinkSync(outside, path.join(namespace, "resources", "outside.txt"));
    const selected = buildWorkflowCatalogModel(project, project).current.find((row) => row.name === "alpha")!;

    expect(() => copyWorkflowNamespace(selected, "personal", project, project)).toThrow(/escapes its allowed root/u);
    expect(existsSync(path.join(home, ".locus-pi", "workflows", "alpha"))).toBe(false);
  });

  it("offers User copy for a flat Project workflow and copies it cleanly", () => {
    const { project, home } = temporaryEnvironment();
    const content = 'export const meta={name:"solo",description:"Solo project"}; export default async()=>"solo";\n';
    writeFlatWorkflow(project, "solo", content);
    const selected = buildWorkflowCatalogModel(project, project).current.find((row) => row.name === "solo")!;

    expect(workflowCopyDestinations(selected)).toEqual(["personal"]);
    const result = copyWorkflowNamespace(selected, "personal", project, project);

    const expectedPath = path.join(home, ".locus-pi", "workflows", "solo.workflow.mjs");
    expect(result).toEqual({
      status: "copied",
      destination: "personal",
      destinationPath: expectedPath,
      rootName: "solo",
    });
    expect(lstatSync(expectedPath).isFile()).toBe(true);
    expect(readFileSync(expectedPath, "utf8")).toBe(content);
    const verificationProject = mkdtempSync(path.join(tmpdir(), "workflow-copy-flat-verify-"));
    roots.push(verificationProject);
    expect(resolveWorkflowTarget({ name: "solo" }, verificationProject, verificationProject).source).toBe("personal");
  });

  it("offers Project copy for a flat User workflow and copies it cleanly", () => {
    const { project, home } = temporaryEnvironment();
    const content = 'export const meta={name:"solo",description:"Solo user"}; export default async()=>"solo";\n';
    writeFlatWorkflow(home, "solo", content);
    const selected = buildWorkflowCatalogModel(project, project).current.find((row) => row.name === "solo")!;

    expect(workflowCopyDestinations(selected)).toEqual(["project"]);
    const result = copyWorkflowNamespace(selected, "project", project, project);

    const expectedPath = path.join(project, ".locus-pi", "workflows", "solo.workflow.mjs");
    expect(result).toEqual({
      status: "copied",
      destination: "project",
      destinationPath: expectedPath,
      rootName: "solo",
    });
    expect(lstatSync(expectedPath).isFile()).toBe(true);
    expect(readFileSync(expectedPath, "utf8")).toBe(content);
    expect(resolveWorkflowTarget({ name: "solo" }, project, project).source).toBe("project");
  });

  it.each(["flat", "folder"] as const)(
    "refuses a flat copy when destination already has a %s workflow with the same root",
    (shape) => {
      const { project, home } = temporaryEnvironment();
      writeFlatWorkflow(project, "solo", 'export default async()=>"project";\n');
      const selected = buildWorkflowCatalogModel(project, project).current.find((row) => row.name === "solo")!;
      const destinationCatalog = path.join(home, ".locus-pi", "workflows");
      mkdirSync(destinationCatalog, { recursive: true });
      const flatDestination = path.join(destinationCatalog, "solo.workflow.mjs");
      const conflictPath = shape === "flat" ? flatDestination : path.join(destinationCatalog, "solo");
      if (shape === "flat") {
        writeFileSync(conflictPath, "keep flat\n", "utf8");
      } else {
        mkdirSync(conflictPath);
        writeFileSync(path.join(conflictPath, "keep.txt"), "keep folder\n", "utf8");
      }

      const result = copyWorkflowNamespace(selected, "personal", project, project);

      expect(result).toEqual({
        status: "exists",
        destination: "personal",
        destinationPath: flatDestination,
        conflictPath,
        rootName: "solo",
      });
      expect(
        shape === "flat"
          ? readFileSync(conflictPath, "utf8")
          : readFileSync(path.join(conflictPath, "keep.txt"), "utf8"),
      ).toContain(`keep ${shape}`);
    },
  );

  it("materializes a confined flat symlink and rejects one escaping its catalog root", () => {
    const { project, home } = temporaryEnvironment();
    const catalog = path.join(project, ".locus-pi", "workflows");
    const confinedTarget = path.join(catalog, "_shared", "confined.mjs");
    mkdirSync(path.dirname(confinedTarget), { recursive: true });
    writeFileSync(confinedTarget, 'export default async()=>"confined";\n', "utf8");
    symlinkSync(confinedTarget, path.join(catalog, "confined.workflow.mjs"));

    const outside = path.join(project, "outside.mjs");
    writeFileSync(outside, 'export default async()=>"outside";\n', "utf8");
    symlinkSync(outside, path.join(catalog, "escaped.workflow.mjs"));

    const model = buildWorkflowCatalogModel(project, project);
    const confinedRow = model.current.find((row) => row.name === "confined")!;
    const escapedRow = model.current.find((row) => row.name === "escaped")!;

    const copied = copyWorkflowNamespace(confinedRow, "personal", project, project);
    expect(copied.status).toBe("copied");
    const copiedPath = path.join(home, ".locus-pi", "workflows", "confined.workflow.mjs");
    expect(lstatSync(copiedPath).isFile()).toBe(true);
    expect(lstatSync(copiedPath).isSymbolicLink()).toBe(false);

    expect(() => copyWorkflowNamespace(escapedRow, "personal", project, project)).toThrow(/escapes its allowed root/u);
    expect(existsSync(path.join(home, ".locus-pi", "workflows", "escaped.workflow.mjs"))).toBe(false);
  });

  it("rejects a non-regular flat source (FIFO) and stale catalog selections without creating destination files", () => {
    const { project, home } = temporaryEnvironment();
    const fifoSource = writeFlatWorkflow(project, "pipe-wf", 'export default async()=>"pipe";\n');
    const deletedSource = writeFlatWorkflow(project, "gone-wf", 'export default async()=>"gone";\n');
    const convertedSource = writeFlatWorkflow(project, "converted-wf", 'export default async()=>"flat";\n');
    const model = buildWorkflowCatalogModel(project, project);
    const pipeRow = model.current.find((row) => row.name === "pipe-wf")!;
    const goneRow = model.current.find((row) => row.name === "gone-wf")!;
    const convertedRow = model.current.find((row) => row.name === "converted-wf")!;

    rmSync(fifoSource);
    execFileSync("mkfifo", [fifoSource]);
    rmSync(deletedSource);
    rmSync(convertedSource);
    const convertedFolder = path.join(project, ".locus-pi", "workflows", "converted-wf");
    mkdirSync(convertedFolder, { recursive: true });
    writeFileSync(path.join(convertedFolder, "converted-wf.workflow.mjs"), 'export default async()=>"folder";\n');

    expect(() => copyWorkflowNamespace(pipeRow, "personal", project, project)).toThrow(
      /no longer in the current catalog|not a regular file/u,
    );
    expect(() => copyWorkflowNamespace(goneRow, "personal", project, project)).toThrow(
      /no longer in the current catalog/u,
    );
    expect(() => copyWorkflowNamespace(convertedRow, "personal", project, project)).toThrow(
      /changed precedence|changed after catalog selection/u,
    );
    expect(existsSync(path.join(home, ".locus-pi", "workflows", "pipe-wf.workflow.mjs"))).toBe(false);
    expect(existsSync(path.join(home, ".locus-pi", "workflows", "gone-wf.workflow.mjs"))).toBe(false);
    expect(existsSync(path.join(home, ".locus-pi", "workflows", "converted-wf.workflow.mjs"))).toBe(false);
  });

  it("rejects symlinked or non-directory destination parent chains before probing conflicts", () => {
    const symlinkEnv = temporaryEnvironment();
    writeFlatWorkflow(symlinkEnv.project, "solo", 'export default async()=>"solo";\n');
    const selectedSymlink = buildWorkflowCatalogModel(symlinkEnv.project, symlinkEnv.project).current.find(
      (row) => row.name === "solo",
    )!;
    const externalDir = mkdtempSync(path.join(tmpdir(), "workflow-copy-external-"));
    roots.push(externalDir);
    writeFileSync(path.join(externalDir, "solo.workflow.mjs"), "existing outside\n", "utf8");
    mkdirSync(path.join(symlinkEnv.home, ".locus-pi"), { recursive: true });
    symlinkSync(externalDir, path.join(symlinkEnv.home, ".locus-pi", "workflows"));

    expect(() => copyWorkflowNamespace(selectedSymlink, "personal", symlinkEnv.project, symlinkEnv.project)).toThrow(
      /symbolic link/u,
    );

    const fileEnv = temporaryEnvironment();
    writeFlatWorkflow(fileEnv.project, "solo", 'export default async()=>"solo";\n');
    const selectedFile = buildWorkflowCatalogModel(fileEnv.project, fileEnv.project).current.find(
      (row) => row.name === "solo",
    )!;
    mkdirSync(path.join(fileEnv.home, ".locus-pi"), { recursive: true });
    writeFileSync(path.join(fileEnv.home, ".locus-pi", "workflows"), "not a directory\n", "utf8");

    expect(() => copyWorkflowNamespace(selectedFile, "personal", fileEnv.project, fileEnv.project)).toThrow(
      /not a directory/u,
    );
  });
});

function writeFlatWorkflow(scopeRoot: string, name: string, content: string): string {
  const filePath = path.join(scopeRoot, ".locus-pi", "workflows", `${name}.workflow.mjs`);
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
  return filePath;
}

function temporaryEnvironment(): { project: string; home: string } {
  const project = mkdtempSync(path.join(tmpdir(), "workflow-copy-project-"));
  const home = mkdtempSync(path.join(tmpdir(), "workflow-copy-home-"));
  roots.push(project, home);
  process.env.HOME = home;
  return { project, home };
}

async function runLiveSmoke(sourcePath: string, source: "package" | "personal"): Promise<unknown> {
  const module = (await import(`${pathToFileURL(sourcePath).href}?copy-proof=${source}-${Date.now()}`)) as {
    default: (dsl: unknown, input: string) => Promise<unknown>;
  };
  return module.default(
    {
      phase: () => undefined,
      log: () => undefined,
      agent: async (_prompt: string, options: { label: string }) =>
        `${source}:${options.label} inspected the directory`,
    },
    "copy proof",
  );
}
