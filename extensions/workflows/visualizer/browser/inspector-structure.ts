/** Fixed, dependency-free browser inspector views for edges and structural nodes. */
export const viewerInspectorStructureScript = String.raw`
const EDGE_KINDS = {
  entry: "Start",
  choice: "Decision",
  condition: "Condition",
  result: "Result",
  fallthrough: "Next case",
  "round-limit": "Round limit",
  sequence: "Next step",
  "pipeline-stage": "Pipeline stage",
  "parallel-fork": "Parallel branch",
  "parallel-join": "Parallel join",
  "if-branch": "Branch",
  "switch-case": "Case",
  "branch-skip": "Skip branch",
  "switch-fallthrough": "No match",
  "branch-join": "Branch merge",
  "switch-break": "Exit switch",
  "loop-next": "Loop repeat",
  "loop-continue": "Loop continue",
  "loop-exit": "Exit loop",
};
const LANE_PRIORITY = ["running", "queued", "awaiting_operator", "failed", "unavailable", "cancelled", "completed", "replayed", "skipped"];
const COUNT_ORDER = ["running", "queued", "awaiting_operator", "completed", "replayed", "skipped", "failed", "unavailable", "cancelled"];

const clipPreview = (text, max) => (!text || text.length <= max ? text : text.slice(0, max - 1) + "…");
const phaseDetailFor = (title) => (title ? state?.graph?.meta?.phases?.find((p) => p.title === title)?.detail : undefined);

function edgeLabel(edge) {
  const base = EDGE_KINDS[edge.transition] || "Transition";
  const label = edge.label && [edge.label, ...(edge.label.more ?? [])].map(l => l.text).join(" · ");
  if (!label) return base;
  if (edge.transition === "if-branch") return label + " branch";
  if (edge.transition === "switch-case") return "Case " + label;
  return label.toLowerCase() === base.toLowerCase() ? base : base + " · " + label;
}

function pickLaneStatus(statuses, fallback) {
  const all = [...(statuses || []), ...(fallback ? [fallback] : [])].filter(Boolean);
  return LANE_PRIORITY.find((st) => all.includes(st)) || all[0] || "";
}

function formatStatusCounts(statuses, total) {
  const counts = {};
  for (const st of statuses) counts[st] = (counts[st] || 0) + 1;
  const parts = COUNT_ORDER.filter((k) => counts[k]).map((k) => counts[k] + " " + k.replace("_", " "));
  const pending = Math.max(0, total - statuses.length);
  if (pending && state?.runId && parts.length) parts.push(pending + " pending");
  return parts.join(" · ");
}

function resolveDisplayTarget(id) {
  if (!id) return null;
  const card = cards.get(id)?.card || state?.scene?.cards?.find((c) => c.wrapperId === id || c.aliasIds?.includes(id));
  if (card) {
    const node = nodes.get(card.id);
    return {
      targetId: card.id,
      title: card.lines.join(" "),
      kind: card.kind,
      status: card.wrapperId ? card.status || "" : node?.status ?? card.status ?? "",
      node,
      wrapper: card.wrapperId ? nodes.get(card.wrapperId) : undefined,
      card,
    };
  }
  const bar = state?.scene?.bars?.find((b) => b.nodeId === id && b.role === "fork");
  const frame = state?.scene?.frames?.find((f) => f.nodeId === id);
  const node = nodes.get(id);
  if (!node && !bar && !frame) return null;
  return {
    targetId: id,
    title: bar?.label || frame?.title || node?.title || id,
    kind: node?.kind || bar?.kind || frame?.kind || "step",
    status: bar?.status ?? frame?.status ?? node?.status ?? "",
    node,
    bar,
    frame,
  };
}

function collectNodeStatuses(list) {
  const out = [];
  for (const item of list || []) {
    if (item.kind === "route" || item.kind === "phase" || item.kind === "helpers") continue;
    const resolved = resolveDisplayTarget(item.id);
    if (item.kind === "agent" || item.kind === "invokeWorkflow") {
      if (resolved?.status || item.status) out.push(resolved?.status || item.status);
      continue;
    }
    if (item.status) out.push(item.status);
    for (const lane of item.lanes || []) out.push(...collectNodeStatuses(lane));
  }
  return out;
}

function unwrapLane(lane) {
  const route = lane[0]?.kind === "route" ? lane[0] : undefined;
  const steps = route ? lane.slice(1) : lane;
  let head = null;
  for (const step of steps || []) {
    if (["helpers", "phase", "route", "publishArtifact", "publishPrimaryArtifact"].includes(step.kind)) continue;
    const resolved = resolveDisplayTarget(step.id);
    if (resolved) {
      head = resolved;
      break;
    }
  }
  return { route, steps, head };
}

function renderNavList(parent, heading, entries) {
  if (!entries.length) return;
  if (heading) element(parent, "h3", heading);
  const list = element(parent, "div", null, "struct-list");
  for (const item of entries) {
    const canJump = Boolean(item.targetId && item.targetId !== selected);
    const rowEl = element(list, canJump ? "button" : "div", null, "struct-item");
    if (canJump) {
      rowEl.type = "button";
      rowEl.onclick = () => select(item.targetId);
    }
    const main = element(rowEl, "span", null, "struct-item-main");
    element(main, "span", item.title, "struct-item-title");
    if (item.sub) element(main, "span", item.sub, "struct-item-sub");
    const right = element(rowEl, "span", null, "chips");
    if (item.status) {
      const pill = element(right, "span", statusBadge(item.status) || item.status, "badge");
      pill.dataset.status = item.status;
    }
    if (canJump) element(right, "span", "→", "struct-item-sub");
  }
}

function renderDataFlow(parent, outputVar, inputRefs) {
  if (!outputVar && !inputRefs?.length) return;
  const wrap = element(parent, "div", null, "jump-row");
  if (outputVar) element(wrap, "span", "const " + outputVar, "code-chip");
  if (outputVar && inputRefs?.length) element(wrap, "span", "→", "struct-item-sub");
  const id = outputVar ? outputVar.replace(/^\{|\}$/gu, "").trim() : "";
  for (const ref of inputRefs || []) {
    element(wrap, "span", ref, id && ref.includes(id) ? "code-chip matched" : "code-chip");
  }
}

function mapStepEntries(steps) {
  return (steps || [])
    .filter((s) => !["helpers", "phase", "publishArtifact", "publishPrimaryArtifact"].includes(s.kind))
    .map((s) => {
      const info = resolveDisplayTarget(s.id);
      return { title: info?.title || s.title, status: info?.status || s.status || "", targetId: info?.targetId };
    });
}

function inspectStructuralNode(n, cardMeta) {
  mounted = dialogue = undefined;
  body.replaceChildren();
  const barMeta = state.scene.bars?.find((b) => b.nodeId === n.id && b.role === "fork");
  const frameMeta = state.scene.frames?.find((f) => f.nodeId === n.id);
  const stageName = cardMeta?.stage || barMeta?.stage || frameMeta?.stage || (n.kind === "phase" ? n.title : undefined);
  const metaLine = [stageName && n.kind !== "phase" ? "stage · " + stageName : "", cardMeta?.subworkflow || "", n.line ? "lines " + n.line + "–" + n.endLine : ""]
    .filter(Boolean)
    .join(" · ");
  if (metaLine) element(body, "small", metaLine);
  renderChildDisposition(body, cardMeta);

  const nodeStatus = barMeta?.status ?? frameMeta?.status ?? n.status ?? "";
  const facts = [];
  let listHeading = "";
  let listEntries = [];

  if (n.kind === "parallel") {
    const count = n.options?.mapped ? n.options.count : n.lanes.length;
    facts.push(count == null ? "One call per item" : count + (count === 1 ? " branch" : " branches"));
    if (typeof n.options?.concurrency === "number" && (count == null || n.options.concurrency < count)) {
      facts.push("max " + n.options.concurrency);
    }
    listHeading = n.options?.mapped ? "Branch template" : "Branches";
    listEntries = (count === 0 ? [] : n.lanes).map((lane, idx) => {
      const { route, steps, head } = unwrapLane(lane);
      const key = route?.title || (Array.isArray(n.options?.keys) ? String(n.options.keys[idx] ?? "") : "");
      return {
        title: head ? head.title : key || "Branch " + (idx + 1),
        sub: key && head && key !== head.title ? key : "",
        status: pickLaneStatus(collectNodeStatuses(steps), head?.status),
        targetId: head?.targetId,
      };
    });
    const counts = formatStatusCounts(listEntries.map((e) => e.status).filter(Boolean), listEntries.length);
    if (counts && !n.options?.mapped) facts.push(counts);
  } else if (n.kind === "pipeline") {
    facts.push(n.lanes.length + (n.lanes.length === 1 ? " stage" : " stages"));
    if (n.options?.concurrency) facts.push("×" + n.options.concurrency);
    listHeading = "Stages";
    listEntries = n.lanes.map((lane, idx) => {
      const { route, steps, head } = unwrapLane(lane);
      return {
        title: idx + 1 + ". " + (head?.title || route?.title || "Stage " + (idx + 1)),
        sub: route?.title && head && route.title !== head.title ? route.title : "",
        status: pickLaneStatus(collectNodeStatuses(steps), head?.status),
        targetId: head?.targetId,
      };
    });
  } else if (n.kind === "loop" || n.kind === "workflow" || n.kind === "invokeWorkflow") {
    if (n.kind === "loop" && n.options?.bound != null) facts.push("max " + n.options.bound);
    listHeading = "Steps";
    listEntries = mapStepEntries(n.lanes[0]);
  } else if (n.kind === "if" || n.kind === "switch") {
    row(body, "Workflow condition", n.title);
    if (state.runId) element(body, "p", "The workflow evaluates this rule. The journal records agent calls, not a yes/no answer for this condition.", "prose-note");
    listHeading = "Possible paths";
    listEntries = state.scene.edges.filter(e => e.kind === "branch" && e.fromId === n.id).map(edge => {
      const label = edge.label ? [edge.label, ...(edge.label.more ?? [])].map(l => l.text).join(" · ") : edgeLabel(edge);
      const dest = edge.toId !== n.id && edge.toId !== edge.routeId ? resolveDisplayTarget(edge.toId) : undefined;
      return { title: dest ? label + " → " + dest.title : label, sub: dest ? "" : "skip", targetId: dest?.targetId };
    });
  }

  if (["return", "throw", "break", "continue", "awaitOperator"].includes(n.kind)) {
    row(body, "Workflow instruction", n.title);
  }
  if (nodeStatus || facts.length) {
    const strip = element(body, "div", null, "meta-strip");
    if (nodeStatus) {
      const pill = element(strip, "span", statusBadge(nodeStatus) || nodeStatus, "badge");
      pill.dataset.status = nodeStatus;
    }
    if (facts.length) element(strip, "span", facts.join(" · "));
  }
  const headingText = byId("heading").textContent || "";
  const note = [n.comment, n.description, phaseDetailFor(stageName)].find((t) => t && !headingText.includes(t));
  if (note) element(body, "p", note, "prose-note");
  renderNavList(body, listHeading, listEntries);
  renderDataFlow(body, n.outputVar, n.inputRefs);
  if (n.badge) element(body, "p", n.badge, "muted");
}

function inspectEdge(edge) {
  mounted = dialogue = undefined;
  body.replaceChildren();
  const fromInfo = resolveDisplayTarget(edge.fromId);
  const toInfo = resolveDisplayTarget(edge.toId ?? edge.target);
  const fromTitle = fromInfo?.title || edge.fromId || "Start";
  const toTitle = toInfo?.title || edge.toId || edge.target || "Next";
  const sameEnds = Boolean(fromInfo && toInfo && fromInfo.targetId === toInfo.targetId);
  byId("heading").textContent = sameEnds
    ? (edge.label?.text ? edge.label.text + " · " : "") + fromTitle
    : fromTitle + " → " + toTitle;

  const routeNode = edge.routeId ? nodes.get(edge.routeId) : undefined;
  const edgeStatus = routeNode?.status || edge.status || "";
  const strip = element(body, "div", null, "meta-strip");
  if (edgeStatus) {
    const pill = element(strip, "span", statusBadge(edgeStatus) || edgeStatus, "badge");
    pill.dataset.status = edgeStatus;
  }
  if (!sameEnds) element(strip, "span", edgeLabel(edge));
  if (state.runId) element(strip, "span", "Possible path in source", "struct-item-sub");

  const jumps = element(body, "div", null, "jump-row");
  if (fromInfo) button(jumps, "From: " + clipPreview(fromInfo.title, 28), () => select(fromInfo.targetId));
  if (toInfo && !sameEnds) button(jumps, "To: " + clipPreview(toInfo.title, 28), () => select(toInfo.targetId));

  renderDataFlow(
    body,
    edge.transition === "parallel-fork" ? undefined : fromInfo?.wrapper?.outputVar || fromInfo?.node?.outputVar,
    toInfo?.wrapper?.inputRefs || toInfo?.node?.inputRefs,
  );
}
`;
