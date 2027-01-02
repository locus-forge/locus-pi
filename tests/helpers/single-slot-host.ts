import type {
  CustomUiComponent,
  CustomUiFactory,
  CustomUiOverlayOptions,
  CustomUiTui,
  ExtensionContext,
  InputResult,
  SelectChoice,
  SelectReturn,
} from "../../extensions/_shared/host/pi-api.js";
import {
  createSingleSlotDialogs,
  type SingleSlotConfirmCall,
  type SingleSlotDialogKind,
  type SingleSlotDialogOptions,
  type SingleSlotInputCall,
  type SingleSlotSelectCall,
  type TrackedDialog,
} from "./single-slot-dialogs.js";

export type {
  SingleSlotConfirmCall,
  SingleSlotDialogKind,
  SingleSlotDialogOptions,
  SingleSlotDialogOutcome,
  SingleSlotInputCall,
  SingleSlotSelectCall,
  SingleSlotSelectChoice,
  TrackedDialog,
} from "./single-slot-dialogs.js";

export interface SingleSlotMount {
  readonly id: number;
  readonly component: CustomUiComponent;
  readonly overlay: boolean;
  displaced: boolean;
  settled: boolean;
  settleKind?: "resolved" | "rejected";
  result?: unknown;
  error?: unknown;
  readonly renderFrames: string[][];
}

export interface StaleCloseClobberEvent {
  readonly mountId: number;
  readonly displacedComponent?: CustomUiComponent;
  readonly clobberedComponent: CustomUiComponent;
  readonly value: unknown;
}

export interface SingleSlotHostUi {
  notify(message: string, level?: "info" | "warning" | "error"): void;
  select(title: string, options: SelectChoice[], opts?: SingleSlotDialogOptions): Promise<SelectReturn>;
  input(
    title: string,
    placeholderOrOpts?: string | ({ default?: string; placeholder?: string } & SingleSlotDialogOptions),
    opts?: SingleSlotDialogOptions,
  ): Promise<InputResult | string | undefined>;
  confirm(title: string, message: string, opts?: SingleSlotDialogOptions): Promise<boolean>;
  custom<T>(
    factory: CustomUiFactory<T>,
    options?: { overlay?: boolean; overlayOptions?: CustomUiOverlayOptions },
  ): Promise<T>;
}

export interface SingleSlotHostOptions {
  tui?: Partial<CustomUiTui> & Record<string, unknown>;
  theme?: unknown;
  keybindings?: unknown;
  renderWidth?: number;
  selectQueue?: Array<string | undefined>;
  inputQueue?: Array<string | undefined>;
  confirmQueue?: Array<boolean | undefined>;
  selectCalls?: SingleSlotSelectCall[];
  confirmCalls?: SingleSlotConfirmCall[];
  customComponents?: CustomUiComponent[];
  customOptions?: Array<{ overlay?: boolean } | undefined>;
  customRenderFrames?: string[][];
}

export interface SingleSlotHost {
  readonly ui: SingleSlotHostUi;
  /** Live single editor slot (0 or 1 non-overlay component), matching Pi's editorContainer. */
  readonly mounted: CustomUiComponent[];
  readonly overlays: CustomUiComponent[];
  readonly mounts: SingleSlotMount[];
  readonly staleCloseClobbers: StaleCloseClobberEvent[];
  readonly dialogs: TrackedDialog[];
  readonly selectQueue: Array<string | undefined>;
  readonly inputQueue: Array<string | undefined>;
  readonly confirmQueue: Array<boolean | undefined>;
  readonly selectCalls: SingleSlotSelectCall[];
  readonly inputCalls: SingleSlotInputCall[];
  readonly confirmCalls: SingleSlotConfirmCall[];
  readonly customRenderFrames: string[][];
  activeComponent(): CustomUiComponent | undefined;
  activeMount(): SingleSlotMount | undefined;
  unsettledMounts(): SingleSlotMount[];
  openDialogs(): TrackedDialog[];
  leakedDialogs(): TrackedDialog[];
  renderActive(width?: number): string[];
  sendInput(data: string | readonly string[], width?: number): Promise<string[]>;
  waitForMount(predicate?: (mount: SingleSlotMount) => boolean, maxTurns?: number): Promise<SingleSlotMount>;
  waitForDialog(predicate?: (dialog: TrackedDialog) => boolean, maxTurns?: number): Promise<TrackedDialog>;
  resolveOpenDialog(value: unknown, kind?: SingleSlotDialogKind): boolean;
  cancelOpenDialog(kind?: SingleSlotDialogKind): boolean;
  dispose(): void;
}

export interface SingleSlotAttachTarget {
  ctx: Pick<ExtensionContext, "ui">;
  selectQueue: string[];
  selectCalls: SingleSlotSelectCall[];
  confirmQueue: boolean[];
  confirmCalls: SingleSlotConfirmCall[];
  customComponents: CustomUiComponent[];
  customOptions: Array<{ overlay?: boolean } | undefined>;
  customRenderFrames: string[][];
}

export type SettlementProbe<T> =
  | { settled: true; status: "fulfilled"; value: T }
  | { settled: true; status: "rejected"; reason: unknown }
  | { settled: false };

export async function flushMicrotasks(predicate?: () => boolean, maxTurns = 100): Promise<void> {
  for (let turn = 0; turn < maxTurns; turn += 1) {
    if (predicate?.() === true) return;
    await Promise.resolve();
  }
}

export async function probeSettlement<T>(promise: Promise<T>, flushTurns = 12): Promise<SettlementProbe<T>> {
  let state: SettlementProbe<T> = { settled: false };
  void promise.then(
    (value) => {
      state = { settled: true, status: "fulfilled", value };
    },
    (reason: unknown) => {
      state = { settled: true, status: "rejected", reason };
    },
  );
  await flushMicrotasks(() => state.settled, flushTurns);
  return state;
}

/**
 * Models Pi's single interactive editor slot and dialog lifecycle faithfully:
 * - Mounting a new non-overlay `custom()` component replaces `mounted`
 *   (`editorContainer.clear(); addChild(component)`) without `dispose()` or
 *   settling the displaced `custom()` promise.
 * - A displaced component's raw `close()` runs Pi's `restoreEditor()` path
 *   (clearing `mounted`) and records the clobber so tests can verify fences.
 * - `select()`, `input()`, and `confirm()` honor `opts.signal` and `opts.timeout`
 *   and track open/leaked dialogs until settled.
 */
export function createSingleSlotHost(options: SingleSlotHostOptions = {}): SingleSlotHost {
  const mounted: CustomUiComponent[] = [];
  const overlays: CustomUiComponent[] = [];
  const mounts: SingleSlotMount[] = [];
  const staleCloseClobbers: StaleCloseClobberEvent[] = [];
  const dialogController = createSingleSlotDialogs({
    ...(options.selectQueue === undefined ? {} : { selectQueue: options.selectQueue }),
    ...(options.inputQueue === undefined ? {} : { inputQueue: options.inputQueue }),
    ...(options.confirmQueue === undefined ? {} : { confirmQueue: options.confirmQueue }),
    ...(options.selectCalls === undefined ? {} : { selectCalls: options.selectCalls }),
    ...(options.confirmCalls === undefined ? {} : { confirmCalls: options.confirmCalls }),
  });
  const customComponents = options.customComponents ?? [];
  const customOptions = options.customOptions ?? [];
  const customRenderFrames = options.customRenderFrames ?? [];
  const defaultWidth = options.renderWidth ?? 80;
  let nextMountId = 1;

  const findActiveMount = (): SingleSlotMount | undefined => {
    const active = mounted[0];
    return active === undefined ? undefined : findLast(mounts, (m) => !m.overlay && m.component === active);
  };

  const captureFrame = (mount: SingleSlotMount, width = defaultWidth): string[] => {
    const lines = [...mount.component.render(width)];
    mount.renderFrames.push(lines);
    customRenderFrames.push(lines);
    return lines;
  };

  const ui: SingleSlotHostUi = {
    notify() {},
    select: dialogController.select,
    input: dialogController.input,
    confirm: dialogController.confirm,
    async custom<T>(factory: CustomUiFactory<T>, customOpts?: { overlay?: boolean }): Promise<T> {
      const isOverlay = customOpts?.overlay === true;
      customOptions.push(customOpts);
      const mountId = nextMountId++;
      return await new Promise<T>((resolve, reject) => {
        let closed = false;
        let mount: SingleSlotMount | undefined;
        const tui: CustomUiTui & Record<string, unknown> = {
          ...(options.tui ?? {}),
          requestRender(force?: boolean) {
            options.tui?.requestRender?.(force);
            if (mount !== undefined && (mount.overlay || mounted[0] === mount.component)) captureFrame(mount);
          },
        };
        const close = (value: T): void => {
          if (closed) return;
          closed = true;
          if (isOverlay) {
            const index = mount === undefined ? -1 : overlays.indexOf(mount.component);
            if (index >= 0) overlays.splice(index, 1);
          } else {
            const current = mounted[0];
            if (current !== undefined && current !== mount?.component) {
              staleCloseClobbers.push({
                mountId,
                ...(mount === undefined ? {} : { displacedComponent: mount.component }),
                clobberedComponent: current,
                value,
              });
            }
            mounted.length = 0;
          }
          if (mount !== undefined) {
            mount.settled = true;
            mount.settleKind = "resolved";
            mount.result = value;
          }
          resolve(value);
        };
        void Promise.resolve(factory(tui, options.theme ?? {}, options.keybindings ?? {}, close))
          .then((component) => {
            if (closed) return;
            mount = { id: mountId, component, overlay: isOverlay, displaced: false, settled: false, renderFrames: [] };
            mounts.push(mount);
            customComponents.push(component);
            if (isOverlay) {
              overlays.push(component);
            } else {
              const previous = findActiveMount();
              if (previous !== undefined) previous.displaced = true;
              mounted.length = 0;
              mounted.push(component);
            }
            captureFrame(mount);
          })
          .catch((error: unknown) => {
            if (closed) return;
            closed = true;
            if (!isOverlay) {
              const previous = findActiveMount();
              if (previous !== undefined) previous.displaced = true;
              mounted.length = 0;
            }
            const failure = error instanceof Error ? error : new Error(String(error));
            if (mount !== undefined) {
              mount.settled = true;
              mount.settleKind = "rejected";
              mount.error = failure;
            }
            reject(failure);
          });
      });
    },
  };

  return {
    ui,
    mounted,
    overlays,
    mounts,
    staleCloseClobbers,
    dialogs: dialogController.dialogs,
    selectQueue: dialogController.selectQueue,
    inputQueue: dialogController.inputQueue,
    confirmQueue: dialogController.confirmQueue,
    selectCalls: dialogController.selectCalls,
    inputCalls: dialogController.inputCalls,
    confirmCalls: dialogController.confirmCalls,
    customRenderFrames,
    activeComponent: () => mounted[0],
    activeMount: findActiveMount,
    unsettledMounts: () => mounts.filter((m) => !m.settled),
    openDialogs: dialogController.openDialogs,
    leakedDialogs: dialogController.openDialogs,
    renderActive(width = defaultWidth) {
      const active = findActiveMount();
      return active === undefined ? [] : captureFrame(active, width);
    },
    async sendInput(data, width = defaultWidth) {
      const frames = typeof data === "string" ? [data] : data;
      for (const frame of frames) {
        const component = mounted[0];
        if (component === undefined) throw new Error("SingleSlotHost.sendInput: no active component is mounted.");
        await component.handleInput?.(frame);
      }
      const active = findActiveMount();
      return active === undefined ? [] : captureFrame(active, width);
    },
    async waitForMount(predicate, maxTurns = 200) {
      const match = await waitForLatest(mounts, predicate, findActiveMount, maxTurns);
      if (match === undefined) throw new Error("SingleSlotHost.waitForMount: expected component did not mount.");
      return match;
    },
    async waitForDialog(predicate, maxTurns = 200) {
      const match = await waitForLatest(
        dialogController.dialogs,
        predicate,
        () => dialogController.findOpenDialog(),
        maxTurns,
      );
      if (match === undefined) throw new Error("SingleSlotHost.waitForDialog: expected dialog did not open.");
      return match;
    },
    resolveOpenDialog: dialogController.resolveOpenDialog,
    cancelOpenDialog: dialogController.cancelOpenDialog,
    dispose: dialogController.dispose,
  };
}

export function attachSingleSlotHost(
  harness: SingleSlotAttachTarget,
  options: boolean | SingleSlotHostOptions = true,
): SingleSlotHost {
  const extra = typeof options === "boolean" ? {} : options;
  const host = createSingleSlotHost({
    selectQueue: harness.selectQueue,
    selectCalls: harness.selectCalls,
    confirmQueue: harness.confirmQueue,
    confirmCalls: harness.confirmCalls,
    customComponents: harness.customComponents,
    customOptions: harness.customOptions,
    customRenderFrames: harness.customRenderFrames,
    ...extra,
  });
  harness.ctx.ui.select = host.ui.select;
  harness.ctx.ui.input = host.ui.input as ExtensionContext["ui"]["input"];
  harness.ctx.ui.confirm = host.ui.confirm;
  if (harness.ctx.ui.custom !== undefined) harness.ctx.ui.custom = host.ui.custom;
  return host;
}

function findLast<T>(items: readonly T[], predicate: (item: T) => boolean): T | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (predicate(items[index]!)) return items[index];
  }
  return undefined;
}

async function waitForLatest<T>(
  items: readonly T[],
  predicate: ((item: T) => boolean) | undefined,
  fallback: () => T | undefined,
  maxTurns: number,
): Promise<T | undefined> {
  let match: T | undefined;
  await flushMicrotasks(() => {
    match = predicate === undefined ? fallback() : findLast(items, predicate);
    return match !== undefined;
  }, maxTurns);
  return match;
}
