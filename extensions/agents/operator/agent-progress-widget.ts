import { agentLiveStore } from "../../_shared/agent-runtime/agent-live-store.js";
import { FleetProgressComponent } from "../../_shared/agent-runtime/ui/fleet-progress.js";
import type { ExtensionContext, WidgetFactoryTui } from "../../_shared/host/pi-api.js";
import { setCommandWidget } from "../../_shared/operator/command-ui.js";
import { setViewerExternalRows } from "../../_shared/operator/viewer-geometry.js";
import { FLEET_MENU_PLACEMENT } from "../../_shared/operator/widget-render.js";

export function installAgentFleetProgress(
  ctx: ExtensionContext,
  key: string,
  label: string,
  runTag: string,
): FleetProgressComponent {
  const tuiHost = ctx.hasUI === true && ctx.mode === "tui";
  const component = new FleetProgressComponent(
    label,
    runTag,
    tuiHost && agentLiveStore.retainSessions,
    tuiHost ? (height) => setViewerExternalRows(`agent-fleet:${key}`, height) : undefined,
  );
  if (ctx.hasUI !== true) return component;
  const options = { placement: FLEET_MENU_PLACEMENT } as const;
  if (ctx.mode !== "tui") {
    const requestRender = () => setCommandWidget(ctx, key, component.render(80), options);
    component.attachTui({ requestRender });
    requestRender();
    return component;
  }
  try {
    setCommandWidget(
      ctx,
      key,
      (tui, theme) => {
        component.attachTui(tui as WidgetFactoryTui, theme);
        return component;
      },
      options,
    );
  } catch {
    // A host can reject a widget after invoking its factory.
    component.dispose();
  }
  return component;
}
