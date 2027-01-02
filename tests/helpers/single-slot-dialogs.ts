import type { InputResult, SelectChoice, SelectReturn } from "../../extensions/_shared/host/pi-api.js";

export type SingleSlotDialogKind = "select" | "input" | "confirm";
export type SingleSlotDialogOutcome = "open" | "answered" | "cancelled" | "aborted" | "timed-out";
export type SingleSlotSelectChoice = string | { value: string; label?: string };

export interface SingleSlotDialogOptions {
  timeout?: number;
  signal?: AbortSignal;
}

export interface SingleSlotSelectCall {
  readonly title: string;
  readonly options: SingleSlotSelectChoice[];
}

export interface SingleSlotInputCall {
  readonly title: string;
  readonly placeholder?: string;
  readonly opts?: SingleSlotDialogOptions;
}

export interface SingleSlotConfirmCall {
  readonly title: string;
  readonly message: string;
  readonly opts?: SingleSlotDialogOptions;
}

export interface TrackedDialog<TKind extends SingleSlotDialogKind = SingleSlotDialogKind> {
  readonly id: number;
  readonly kind: TKind;
  readonly title: string;
  readonly message?: string;
  readonly placeholder?: string;
  readonly options?: SelectChoice[];
  readonly signal?: AbortSignal;
  readonly timeout?: number;
  open: boolean;
  outcome: SingleSlotDialogOutcome;
  value?: unknown;
  resolve(value: unknown): void;
  cancel(): void;
}

export interface SingleSlotDialogControllerOptions {
  selectQueue?: Array<string | undefined>;
  inputQueue?: Array<string | undefined>;
  confirmQueue?: Array<boolean | undefined>;
  selectCalls?: SingleSlotSelectCall[];
  confirmCalls?: SingleSlotConfirmCall[];
}

export interface SingleSlotDialogController {
  readonly dialogs: TrackedDialog[];
  readonly selectQueue: Array<string | undefined>;
  readonly inputQueue: Array<string | undefined>;
  readonly confirmQueue: Array<boolean | undefined>;
  readonly selectCalls: SingleSlotSelectCall[];
  readonly inputCalls: SingleSlotInputCall[];
  readonly confirmCalls: SingleSlotConfirmCall[];
  select(title: string, options: SelectChoice[], opts?: SingleSlotDialogOptions): Promise<SelectReturn>;
  input(
    title: string,
    placeholderOrOpts?: string | ({ default?: string; placeholder?: string } & SingleSlotDialogOptions),
    opts?: SingleSlotDialogOptions,
  ): Promise<InputResult | string | undefined>;
  confirm(title: string, message: string, opts?: SingleSlotDialogOptions): Promise<boolean>;
  openDialogs(): TrackedDialog[];
  findOpenDialog(kind?: SingleSlotDialogKind): TrackedDialog | undefined;
  resolveOpenDialog(value: unknown, kind?: SingleSlotDialogKind): boolean;
  cancelOpenDialog(kind?: SingleSlotDialogKind): boolean;
  dispose(): void;
}

/**
 * Models `@earendil-works/pi-coding-agent` `select()`, `input()`, and `confirm()`
 * dialog lifecycles with faithful `opts.signal` abort and `opts.timeout` handling,
 * plus open/leaked dialog tracking.
 */
export function createSingleSlotDialogs(options: SingleSlotDialogControllerOptions = {}): SingleSlotDialogController {
  const dialogs: TrackedDialog[] = [];
  const activeCleanups = new Set<() => void>();
  const selectQueue = options.selectQueue ?? [];
  const inputQueue = options.inputQueue ?? [];
  const confirmQueue = options.confirmQueue ?? [];
  const selectCalls = options.selectCalls ?? [];
  const inputCalls: SingleSlotInputCall[] = [];
  const confirmCalls = options.confirmCalls ?? [];
  let nextDialogId = 1;

  const openTrackedDialog = <TKind extends SingleSlotDialogKind, TResult>(config: {
    kind: TKind;
    title: string;
    message?: string;
    placeholder?: string;
    options?: SelectChoice[];
    dialogOpts?: SingleSlotDialogOptions;
    cancelledValue: TResult;
    queued: () => { matched: true; value: TResult; outcome: "answered" | "cancelled" } | { matched: false };
  }): Promise<TResult> => {
    const signal = config.dialogOpts?.signal;
    const timeout = config.dialogOpts?.timeout;
    return new Promise<TResult>((resolvePromise) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        signal?.removeEventListener("abort", onAbort);
        activeCleanups.delete(cleanup);
      };
      const dialog: TrackedDialog<TKind> = {
        id: nextDialogId++,
        kind: config.kind,
        title: config.title,
        ...(config.message === undefined ? {} : { message: config.message }),
        ...(config.placeholder === undefined ? {} : { placeholder: config.placeholder }),
        ...(config.options === undefined ? {} : { options: config.options }),
        ...(signal === undefined ? {} : { signal }),
        ...(timeout === undefined ? {} : { timeout }),
        open: true,
        outcome: "open",
        resolve: (value) => settle(value === undefined ? "cancelled" : "answered", value as TResult),
        cancel: () => settle("cancelled", config.cancelledValue),
      };
      const settle = (outcome: Exclude<SingleSlotDialogOutcome, "open">, value: TResult): void => {
        if (settled) return;
        settled = true;
        cleanup();
        dialog.open = false;
        dialog.outcome = outcome;
        dialog.value = value;
        resolvePromise(value);
      };
      const onAbort = (): void => settle("aborted", config.cancelledValue);
      dialogs.push(dialog);
      if (signal?.aborted === true) return settle("aborted", config.cancelledValue);
      const immediate = config.queued();
      if (immediate.matched) return settle(immediate.outcome, immediate.value);
      activeCleanups.add(cleanup);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (timeout !== undefined && Number.isFinite(timeout) && timeout > 0) {
        timer = setTimeout(() => settle("timed-out", config.cancelledValue), timeout);
      }
    });
  };

  const findOpenDialog = (kind?: SingleSlotDialogKind): TrackedDialog | undefined => {
    for (let index = dialogs.length - 1; index >= 0; index -= 1) {
      const dialog = dialogs[index]!;
      if (dialog.open && (kind === undefined || dialog.kind === kind)) return dialog;
    }
    return undefined;
  };

  return {
    dialogs,
    selectQueue,
    inputQueue,
    confirmQueue,
    selectCalls,
    inputCalls,
    confirmCalls,
    async select(title, choices, opts) {
      selectCalls.push({ title, options: choices });
      return openTrackedDialog<"select", SelectReturn>({
        kind: "select",
        title,
        options: choices,
        ...(opts === undefined ? {} : { dialogOpts: opts }),
        cancelledValue: undefined,
        queued: () => dequeueSelect(selectQueue, choices),
      });
    },
    async input(title, placeholderOrOpts, opts) {
      const placeholder = typeof placeholderOrOpts === "string" ? placeholderOrOpts : placeholderOrOpts?.placeholder;
      const dialogOpts =
        opts ?? (typeof placeholderOrOpts === "object" && placeholderOrOpts !== null ? placeholderOrOpts : undefined);
      inputCalls.push({
        title,
        ...(placeholder === undefined ? {} : { placeholder }),
        ...(dialogOpts === undefined ? {} : { opts: dialogOpts }),
      });
      return openTrackedDialog<"input", string | undefined>({
        kind: "input",
        title,
        ...(placeholder === undefined ? {} : { placeholder }),
        ...(dialogOpts === undefined ? {} : { dialogOpts }),
        cancelledValue: undefined,
        queued: () => dequeueSimple(inputQueue, undefined),
      });
    },
    async confirm(title, message, opts) {
      confirmCalls.push({ title, message, ...(opts === undefined ? {} : { opts }) });
      return openTrackedDialog<"confirm", boolean>({
        kind: "confirm",
        title,
        message,
        ...(opts === undefined ? {} : { dialogOpts: opts }),
        cancelledValue: false,
        queued: () => dequeueSimple(confirmQueue, false),
      });
    },
    openDialogs: () => dialogs.filter((dialog) => dialog.open),
    findOpenDialog,
    resolveOpenDialog(value, kind) {
      const dialog = findOpenDialog(kind);
      if (dialog === undefined) return false;
      dialog.resolve(value);
      return true;
    },
    cancelOpenDialog(kind) {
      const dialog = findOpenDialog(kind);
      if (dialog === undefined) return false;
      dialog.cancel();
      return true;
    },
    dispose() {
      for (const cleanup of [...activeCleanups]) cleanup();
    },
  };
}

function dequeueSelect(
  queue: Array<string | undefined>,
  choices: SelectChoice[],
): { matched: true; value: SelectReturn; outcome: "answered" | "cancelled" } | { matched: false } {
  if (queue.length === 0) return { matched: false };
  const queued = queue.shift();
  if (queued === undefined) return { matched: true, value: undefined, outcome: "cancelled" };
  const match = choices.find((choice) =>
    typeof choice === "string"
      ? choice === queued || choice.startsWith(`${queued} `) || choice.startsWith(`${queued} -`)
      : choice.value === queued || choice.label === queued,
  );
  if (match === undefined) return { matched: true, value: undefined, outcome: "cancelled" };
  return typeof match === "string"
    ? { matched: true, value: match, outcome: "answered" }
    : { matched: true, value: { value: match.value, label: match.label, cancelled: false }, outcome: "answered" };
}

function dequeueSimple<T>(
  queue: Array<T | undefined>,
  cancelledValue: T,
): { matched: true; value: T; outcome: "answered" | "cancelled" } | { matched: false } {
  if (queue.length === 0) return { matched: false };
  const queued = queue.shift();
  return queued === undefined
    ? { matched: true, value: cancelledValue, outcome: "cancelled" }
    : { matched: true, value: queued, outcome: "answered" };
}
