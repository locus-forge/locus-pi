/** Run cards represent visits to a source node. Keep selection anchored to the recorded call. */
export const viewerRunPathScript = String.raw`
let latestState, showWorkflow = false;
const runPath = () => state?.runScene && state.scene === state.runScene;
function displayedCard(nodeId, logicalId) {
  return runPath()
    ? state.scene.cards.find((c) => c.nodeId === nodeId && (!logicalId || c.logicalId === logicalId))
    : cards.get(nodeId)?.card;
}
function centerCard(card) {
  if (!card) return;
  const cx = (card.x + card.width / 2) * zoom;
  const cy = (card.y + card.height / 2) * zoom;
  canvas.scrollLeft = Math.max(0, Math.round(cx - (canvas.clientWidth || 360) / 2));
  canvas.scrollTop = Math.max(0, Math.round(cy - (canvas.clientHeight || 560) / 2));
}
function jumpToCall(call) {
  // A visit link targets its current attempt even when the previous retry
  // of this same visit is already selected.
  physical = undefined;
  if (panel.querySelector?.(".pi-frame")) mounted = undefined;
  select(call.nodeId, call.id);
  centerCard(displayedCard(call.nodeId, call.id));
}
// This selection belongs to the root run. It is never a synthetic agent or
// an extra step in the sequence of journal calls.
const resultId = "__workflow_result__";

function visitLabel(call, visits) {
  const loop = call.loop;
  if (loop) return "Round " + loop.round + " of " + loop.limit;
  return visits.length > 1 ? "Visit " + (visits.indexOf(call) + 1) + " of " + visits.length : "";
}

function compactLabel(value, limit = 96) {
  const line = value.slice(0, limit).replace(/[\ud800-\udbff]$/u, "").replace(/\s+/gu, " ").trim();
  return value.length > limit ? line + "…" : line;
}

function showRunOutcome() {
  const status = byId("status");
  const outcome = state.outcome;
  status.hidden = !state.runId;
  status.textContent = state.runId ? "Workflow " + state.status.replaceAll("_", " ") : "";
  status.dataset.status = outcome?.failure && !outcome.executionError ? "returned" : state.status || "";
  const decision = byId("decision");
  decision.hidden = !outcome?.decision;
  decision.textContent = outcome?.decision ? "Decision: " + compactLabel(outcome.decision, 48) : "";
  const result = byId("view-result");
  result.hidden = !(outcome?.text || outcome?.structured || (outcome?.primary && outcome.primary !== "unavailable"));
  result.onclick = result.hidden ? null : () => {
    select(resultId);
    panel.scrollTop = 0;
    if (document.hasFocus?.()) byId("heading").focus({ preventScroll: true });
  };

  // Equal values support navigation, not provenance. Never borrow a child
  // workflow's choice, an earlier retry, or a parallel sibling's position.
  const matches = outcome?.decision ? state.calls.filter((c) =>
    c.evidenceRunId === state.runId && c.attempts.at(-1)?.choiceDecision?.value === outcome.decision
  ) : [];
  const last = matches.at(-1);
  const group = last?.attempts.at(-1)?.groupId;
  const ambiguous = group && matches.some((c) => c !== last && c.attempts.at(-1)?.groupId === group);
  const match = !ambiguous && (runPath() || matches.length === 1) ? last : undefined;
  const hint = byId("choice-match");
  hint.hidden = !outcome?.decision;
  hint.textContent = "";
  if (match) {
    const fallback = match.attempts.at(-1).choiceDecision.source === "fallback";
    const visits = state.calls.filter((c) => c.nodeId === match.nodeId);
    hint.textContent = [
      (matches.length > 1 ? "Last matching " : "Matching ") + (fallback ? "fallback" : "choice"),
      compactLabel(cardTitle(match.nodeId), 60), visitLabel(match, visits),
      match.loop && match.loop.round === match.loop.limit ? "Last allowed round" : "",
    ].filter(Boolean).join(" · ");
  } else if (outcome?.decision) {
    hint.textContent = last ? "Multiple matching calls" : "No matching choice recorded";
  }
  const button = byId("focus-decision");
  button.hidden = !match;
  button.onclick = match ? () => {
    jumpToCall(match);
    jumpToSection("answer");
  } : null;
  byId("focus-issue").hidden = true;
}

function outcomeLabel(outcome) {
  if (state.outcomeDeferred) return "Loading workflow result…";
  if (!outcome) return "Workflow result unavailable";
  const parts = [];
  if (outcome.budgetStop) parts.push("Budget limit reached: " + outcome.budgetStop);
  if (outcome.executionError) parts.push("Execution error");
  if (outcome.partial) parts.push("Partial result");
  if (outcome.failure === "ok-false") parts.push("Goal not met (workflow returned ok: false)");
  if (outcome.returnedStatus) parts.push("Returned status: " + outcome.returnedStatus);
  if (outcome.reason) parts.push("Workflow reason: " + compactLabel(outcome.reason));
  if (outcome.primary === "unavailable") parts.push("Published report unavailable");
  if (!outcome.text && !outcome.structured && (!outcome.primary || outcome.primary === "unavailable"))
    parts.push("No workflow result recorded");
  else if (!outcome.text && !outcome.primary && outcome.structured) parts.push("Structured result only");
  else if (!outcome.text && outcome.primary && outcome.primary !== "unavailable") parts.push("Primary report available");
  return parts.join(" · ");
}

function showFinishedActivity(label, failedCalls, done, total) {
  const last = runPath() && state.calls.at(-1);
  const focus = byId("focus-active");
  const group = last && last.attempts.at(-1)?.groupId;
  focus.hidden = !last || (!!group && state.calls.at(-2)?.attempts.at(-1)?.groupId === group);
  if (focus.textContent !== "View last call") focus.textContent = "View last call";
  focus.onclick = focus.hidden ? null : () => jumpToCall(last);
  const issue = byId("focus-issue");
  issue.hidden = !failedCalls.length;
  issue.onclick = issue.hidden ? null : () => jumpToCall(failedCalls[0].call);
  const failedNames = failedCalls.slice(0, 2).map(({call, attempt}) =>
    cardTitle(call.nodeId) + (attempt.failureCause ? " (" + attempt.failureCause + ")" : ""));
  const text = [
    outcomeLabel(state.outcome),
    failedNames.length ? "Agent issue: " + failedNames.join(", ") : "",
    total ? done + "/" + total + " agent calls completed" : "No agent calls recorded",
  ].filter(Boolean).join(" · ");
  if (label.textContent !== text) label.textContent = text;
}

function resultDocument(title, text) {
  const heading = element(body, "div", null, "answer-heading");
  element(heading, "h3", title);
  const box = element(body, "div", null, "result-box md-body");
  const toggle = button(heading, "Plain text", () => {
    const plain = toggle.getAttribute("aria-pressed") !== "true";
    toggle.setAttribute("aria-pressed", String(plain));
    box.replaceChildren();
    if (plain) element(box, "pre", text, "answer-text");
    else renderMarkdown(box, text);
  });
  renderMarkdown(box, text);
}

function inspectResult() {
  // Keep the reading mode, keyboard focus and expanded fields when a
  // historical server repeats its initial state in the terminal event.
  const outcome = state.outcome;
  if (mounted?.outcome && JSON.stringify(mounted.outcome) === JSON.stringify(outcome)) return;
  dialogue = undefined;
  mounted = { outcome };
  body.replaceChildren();
  byId("heading").textContent = "Workflow result";
  const detail = outcomeLabel(outcome);
  if (outcome.decision) element(body, "strong", "Workflow decision: " + compactLabel(outcome.decision, 48));
  if (detail) element(body, "p", detail, "muted");
  for (const [name, value, limit] of [["decision", outcome.decision, 48], ["reason", outcome.reason, 96]]) {
    if (!value || value === compactLabel(value, limit)) continue;
    const full = element(body, "details");
    element(full, "summary", "Full workflow " + name);
    element(full, "pre", value);
  }
  const primary = outcome.primary;
  const published = primary && primary !== "unavailable" ? primary : undefined;
  if (outcome.text) {
    const title = outcome.structured ? "Returned summary" : "Returned text";
    resultDocument(title + (published?.sameAsReturn ? " · " + published.name + " (primary report)" : ""), outcome.text);
  }
  if (published?.text) resultDocument("Primary report · " + published.name, published.text);
  if (outcome.structured) {
    element(body, "p", "Inspect the run in Pi. The full return is in this run’s runtime/result.json.", "muted");
    element(body, "pre", "/workflows status " + state.runId);
  }
}
function setView(workflow) {
  if (showWorkflow === workflow) return;
  if (selected || selectedEdgeId) closePanel();
  showWorkflow = workflow;
  apply(latestState);
  fitWidth();
  canvas.scrollTop = 0;
}
function selectView(next) {
  latestState = next;
  const diagram = showWorkflow || !next.runId;
  byId("views").hidden = !next.runId;
  byId("view-run").textContent = next.runScene ? "Run path" : "Run details";
  byId("view-run").setAttribute("aria-pressed", String(!diagram));
  byId("view-workflow").setAttribute("aria-pressed", String(diagram));
  byId("view-caption").textContent = diagram
    ? "Steps and possible paths"
    : next.runScene ? "Arrows show call order" : "Activity by step";
  if (diagram) return { graph: next.graph, scene: next.scene, calls: [] };
  return { ...next, scene: next.runScene ?? next.runOverview ?? next.scene };
}
byId("view-run").onclick = () => setView(false);
byId("view-workflow").onclick = () => setView(true);
`;
