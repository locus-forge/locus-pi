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
  select(call.nodeId, call.id);
  centerCard(displayedCard(call.nodeId, call.id));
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
