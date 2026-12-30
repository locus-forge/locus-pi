import type { GraphNode } from "../graph.js";
import type { DecisionSubject } from "../analysis/decisions.js";
import type { DisplayNode, DisplayBranchNode, DisplayCardNode } from "./scene.js";

export interface RouteCheck {
  test: GraphNode;
  steps: DisplayNode[];
  exits?: Array<{ target: string; labels: string[] }>;
}
type Lane = DisplayBranchNode["lanes"][number];
const stops = (lane: Lane) => Boolean(lane.steps.at(-1)?.terminates);

function containsExit(nodes: DisplayNode[], exit: DisplayCardNode["exitKind"]): boolean {
  return nodes.some((n) => {
    if (n.type === "card") return n.exitKind === exit;
    if (n.type === "branch")
      return (
        !(exit === "switch-break" && n.branchKind === "switch") && n.lanes.some((l) => containsExit(l.steps, exit))
      );
    if (n.type === "frame" && n.frameKind === "loop" && exit === "result") return containsExit(n.steps, exit);
    return false;
  });
}

export function loopStops(steps: DisplayNode[], bound: number | undefined, forever: boolean) {
  if (containsExit(steps, "break")) return false;
  if (forever) return true;
  return !!bound && !!steps.at(-1)?.terminates && !containsExit(steps, "continue");
}

/** The callback boundary consumes successful returns. An early return still
 * skips the rest of its own sequence. Throws and group failures do not join. */
export function callback(steps: DisplayNode[]) {
  return { steps, hasResult: containsExit(steps, "result") };
}

export function callbackStops(body: ReturnType<typeof callback>) {
  return !body.hasResult && Boolean(body.steps.at(-1)?.terminates);
}

function switchRoutes(node: DisplayBranchNode) {
  const values = node.subject?.values;
  const remaining = new Set(values);
  for (const lane of node.lanes) {
    if (lane.caseValue !== undefined) remaining.delete(lane.caseValue);
  }
  const seen = new Set<string>();
  const arms: Lane[] = [];
  let labels: string[] = [];
  for (const [index, lane] of node.lanes.entries()) {
    const fallback = lane.caseKind === "unmatched" || lane.caseKind === "default";
    if (!values) labels.push(lane.label);
    else if (fallback) labels.push(...remaining);
    else if (lane.caseValue !== undefined && values.includes(lane.caseValue) && !seen.has(lane.caseValue)) {
      labels.push(lane.caseValue);
      seen.add(lane.caseValue);
    }
    // An empty case shares the next block, except for the implicit no-match
    // route, which skips all the cases.
    const next = node.lanes[index + 1];
    if (!lane.steps.length && !lane.endsCase && next && next.caseKind !== "unmatched") {
      for (const check of node.checks ?? [])
        for (const exit of check.exits ?? []) if (exit.target === lane.routeId) exit.target = next.routeId!;
      continue;
    }
    if (labels.length || arms.at(-1)?.fallthrough) {
      lane.labels = labels;
      lane.label = labels.join(" · ");
      lane.fallthrough = Boolean(!stops(lane) && !lane.endsCase && next && next.caseKind !== "unmatched");
      arms.push(lane);
    }
    labels = [];
  }
  node.lanes = arms;
  node.hasSwitchBreak = arms.some((l) => containsExit(l.steps, "switch-break"));
  node.terminates = !node.hasSwitchBreak && arms.length > 0 && arms.every((l) => l.fallthrough || stops(l));
}

function sameChoice(node: DisplayNode | undefined, source: DecisionSubject): node is DisplayBranchNode {
  return (
    node?.type === "branch" &&
    node.branchKind === "if" &&
    !!node.test &&
    "subject" in node.test &&
    node.test.subject.agentId === source.agentId &&
    node.test.subject.field === source.field
  );
}

function choiceArms(node: DisplayBranchNode, tail: DisplayNode[], source: DecisionSubject) {
  const arms: Lane[] = [];
  let pending = source.values;
  let current = node;
  while (current.test && "subject" in current.test) {
    const yes = current.lanes[0]!,
      no = current.lanes[1]!;
    const matches = new Set(current.test.yes);
    const labels = pending.filter((v) => matches.has(v));
    pending = pending.filter((v) => !matches.has(v));
    if (labels.length) arms.push({ ...yes, label: labels.join(" · "), labels });
    if (!pending.length) break;
    const nested = no.steps[0];
    if (no.steps.length === 1 && sameChoice(nested, source)) {
      current = nested;
      continue;
    }
    const next = tail[0];
    if (
      !no.steps.length &&
      sameChoice(next, source) &&
      next.test &&
      "subject" in next.test &&
      (arms.every(stops) || (!next.lanes[1]?.steps.length && next.test.yes.every((v) => pending.includes(v))))
    ) {
      current = next;
      tail.shift();
      continue;
    }
    // The remainder is exclusive only if every preceding alternative exits.
    const steps = !no.steps.length && arms.every(stops) ? tail.splice(0) : no.steps;
    arms.push({ ...no, steps, labels: pending, label: pending.join(" · ") });
    break;
  }
  node.lanes = arms;
  node.terminates = arms.every(stops);
}

/** Normalize bottom-up. Never move a test across another visible agent, a
 * loop boundary or a second source that happens to use the same name. */
export function analyzeRoutes(steps: DisplayNode[]): DisplayNode[] {
  for (let i = steps.length - 1; i >= 0; i--) {
    const node = steps[i]!;
    if (node.type === "branch") {
      if (node.checks) {
        for (const item of node.checks) {
          const { test, steps: inputs } = item;
          const decision = test.decision;
          let agent = inputs.at(-1);
          if (
            decision &&
            "subject" in decision &&
            !agent &&
            item === node.checks[0] &&
            steps[i - 1]?.id === decision.subject.agentId
          ) {
            agent = steps[--i]!;
            steps.splice(i, 1);
            inputs.push(agent);
          }
          const direct = decision && "subject" in decision && agent?.id === decision.subject.agentId;
          let labels = [["Yes"], ["No"]];
          if (direct) labels = [decision.yes, decision.subject.values.filter((v) => !decision.yes.includes(v))];
          else {
            if (decision && "round" in decision) labels = decision.labels.map((s) => [s]);
            inputs.push({
              type: "card",
              kind: "if",
              id: test.id,
              title: decision && "round" in decision ? "Round limit" : test.title,
              eyebrow: "BRANCH",
              detail: "",
              compact: true,
            });
          }
          item.exits = test.targets!.map((target, j) => ({ target, labels: labels[j]! }));
        }
      }
      if (node.branchKind === "switch") switchRoutes(node);
      const test = node.test;
      if (test && "round" in test) {
        node.lanes.forEach((lane, j) => (lane.label = test.labels[j]!));
        node.title = "Round limit";
        const [yes, no] = node.lanes;
        if (yes && no && stops(yes) && !no.steps.length) {
          no.steps = steps.splice(i + 1);
          node.terminates = stops(no);
        }
      }
      const subject = node.subject ?? (test && "subject" in test ? test.subject : undefined);
      let prev = steps[i - 1];
      const artifact = prev?.type === "card" && prev.kind === "publishArtifact" ? prev : undefined;
      if (artifact) prev = steps[i - 2];
      if (subject && prev?.type === "card" && prev.id === subject.agentId) {
        if (artifact) {
          prev.detail = [prev.detail, "Artifact · " + artifact.title].filter(Boolean).join(" · ");
          prev.aliasIds = [...(prev.aliasIds ?? []), artifact.id];
        }
        const n = artifact ? 2 : 1;
        steps.splice(i - n, n);
        i -= n;
        node.decision = prev;
        if (node.branchKind === "if") {
          const tail = steps.splice(i + 1);
          choiceArms(node, tail, subject);
          steps.push(...tail);
        }
      }
    }
    if (node.terminates) steps.length = i + 1;
  }
  return steps;
}
