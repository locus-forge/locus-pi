import type { GraphNode } from "../graph.js";
import { projectDisplayGraph, type DisplayBranchNode, type DisplayNode } from "./scene.js";

/** Keep the source diagram independent of observed calls and their status.
 * Branch destinations have already been determined by the route analysis. */
export function projectDiagram(nodes: GraphNode[]): DisplayNode[] {
  function declarations(list: GraphNode[]): GraphNode[] {
    return list
      .filter((n) => n.line > 0)
      .map((n) => {
        const { status, evidenceRunId, fallback, ...source } = n;
        if (status && source.kind === "invokeWorkflow") delete source.badge;
        return { ...source, lanes: n.lanes.map(declarations) };
      });
  }
  function simplify(steps: DisplayNode[], repeat = false): void {
    for (let i = steps.length - 1; i >= 0; i--) {
      const step = steps[i]!;
      if (step.type === "parallel") {
        for (const lane of step.lanes) {
          simplify(lane.steps);
          const first = lane.steps[0];
          if (first?.type === "card" && first.kind === "agent" && step.stage && !first.stage) first.stage = step.stage;
        }
      } else if (step.type === "frame") {
        if (step.callbacks) for (const body of step.callbacks) simplify(body.steps);
        else simplify(step.steps, step.frameKind === "loop" && !step.update && (step.bound ?? 2) > 1);
      } else if (step.type === "branch") {
        for (const lane of step.lanes) {
          simplify(lane.steps);
          const child = lane.steps[0];
          if (
            step.decision &&
            lane.steps.length === 1 &&
            child?.type === "branch" &&
            child.test &&
            "round" in child.test
          )
            child.branchKind = "round-limit";
        }
        if (repeat && step.decision && i === steps.length - 1 && step.branchKind === "if" && !step.checks)
          returnToLoop(step);
      } else if (step.kind === "return" && step.exitKind === "return") {
        const prev = steps[i - 1];
        // A named failure or an explicit return value needs its own endpoint.
        // Only the generic outcome of the final agent fits on the agent card.
        if (prev?.type === "card" && prev.kind === "agent" && step.outcome && !prev.detail && step.title.length <= 36) {
          prev.exitNote = step.title;
          prev.terminates = true;
          prev.exitKind = "return";
          steps.splice(i, 1);
        }
      }
    }
  }
  const display = projectDisplayGraph(declarations(nodes));
  simplify(display);
  return display;
}

/** A single trailing lane can go straight back around the loop. Keep it on
 * the right so the return arrow never crosses a sibling. */
function returnToLoop(step: DisplayBranchNode) {
  const open = step.lanes.filter((lane) => !lane.steps.at(-1)?.terminates);
  const lane = open[0];
  const tail = lane?.steps.at(-1);
  if (open.length !== 1 || !lane) return;
  if (tail?.type === "branch" && tail.branchKind === "round-limit") {
    returnToLoop(tail);
    if (!tail.terminates) return;
  } else {
    if (tail?.type !== "card" || tail.kind !== "agent") return;
    tail.exitKind = "continue";
    tail.terminates = true;
  }
  step.terminates = true;
  step.lanes = [...step.lanes.filter((item) => item !== lane), lane];
}
