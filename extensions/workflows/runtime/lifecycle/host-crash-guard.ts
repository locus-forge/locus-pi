/**
 * Run-scoped net for host-fatal async failures, refcounted across active runs.
 *
 * Out-of-band `unhandledRejection` / `uncaughtException` events bypass awaited
 * try/catch blocks and would otherwise terminate the Pi host process. When one
 * fires, active runs abort their run-local signal and wait up to a bounded grace
 * window for branches to drain before finalization releases or retains leases.
 *
 * Trade-off: while runs overlap, a genuinely unrelated detached failure cannot
 * be attributed to one run, so it fans out to every active run (keeping the host
 * alive outweighs attribution purity on a primarily serial surface).
 */

export const OUT_OF_BAND_DRAIN_GRACE_MS = 2_000;

export interface HostCrashGuardOptions {
  onOutOfBandFailure?: (error: Error) => void;
  drain?: (error: Error) => Promise<void>;
  onUndrained?: (graceMs: number, outOfBand: boolean) => void;
  drainGraceMs?: number;
}

const activeRuns = new Set<(error: unknown) => void>();

const onHostUnhandledRejection = (reason: unknown): void => routeOutOfBandFailure(reason);
const onHostUncaughtException = (error: unknown): void => routeOutOfBandFailure(error);

function routeOutOfBandFailure(error: unknown): void {
  for (const reject of [...activeRuns]) reject(error);
}

export async function awaitBoundedDrain(
  work: () => Promise<void>,
  graceMs = OUT_OF_BAND_DRAIN_GRACE_MS,
): Promise<boolean> {
  let settled = false;
  const drainPromise = Promise.resolve()
    .then(work)
    .then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      drainPromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, graceMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  return settled;
}

export function safeErrorMessage(error: unknown): string {
  try {
    if (error instanceof Error) return typeof error.message === "string" ? error.message : String(error.message);
    return String(error);
  } catch {
    return "[unprintable error]";
  }
}

function toSafeError(error: unknown, prefix = ""): Error {
  try {
    if (error instanceof Error) return error;
  } catch {
    // Fall through to safe normalization when instanceof traps on hostile proxies.
  }
  const text = safeErrorMessage(error);
  return new Error(prefix === "" ? text : `${prefix}${text}`);
}

export async function runGuardedAgainstHostCrash<T>(
  run: () => Promise<T>,
  options: HostCrashGuardOptions = {},
): Promise<T> {
  let firstFatal: Error | undefined;
  let sink!: (error: unknown) => void;
  const fatal = new Promise<{ error: Error }>((resolve) => {
    sink = (error: unknown) => {
      const normalized = toSafeError(error, "workflow run failed out-of-band: ");
      firstFatal ??= normalized;
      resolve({ error: normalized });
    };
  });

  activeRuns.add(sink);
  if (activeRuns.size === 1) {
    process.on("unhandledRejection", onHostUnhandledRejection);
    process.on("uncaughtException", onHostUncaughtException);
  }
  try {
    let runSettled = false;
    const runOutcome = Promise.resolve()
      .then(run)
      .then(
        (value) => {
          runSettled = true;
          return { ok: true as const, value };
        },
        (error: unknown) => {
          runSettled = true;
          return { ok: false as const, error };
        },
      );
    const raceWinner = await Promise.race([
      runOutcome.then((outcome) => ({ kind: "run" as const, outcome })),
      fatal.then(({ error }) => ({ kind: "fatal" as const, error })),
    ]);
    const graceMs = options.drainGraceMs ?? OUT_OF_BAND_DRAIN_GRACE_MS;
    if (raceWinner.kind === "run") {
      if (options.drain !== undefined) {
        const drainReason = raceWinner.outcome.ok
          ? new Error("workflow entry has settled")
          : toSafeError(raceWinner.outcome.error);
        const drained = await awaitBoundedDrain(() => options.drain!(drainReason), graceMs);
        if (!drained) options.onUndrained?.(graceMs, false);
      }
      if (!raceWinner.outcome.ok) throw raceWinner.outcome.error;
      if (firstFatal !== undefined) throw firstFatal;
      return raceWinner.outcome.value;
    }
    options.onOutOfBandFailure?.(raceWinner.error);
    if (!runSettled || options.drain !== undefined) {
      const drained = await awaitBoundedDrain(async () => {
        await Promise.all([
          runOutcome,
          ...(options.drain === undefined
            ? []
            : [
                Promise.resolve()
                  .then(() => options.drain!(raceWinner.error))
                  .catch(() => undefined),
              ]),
        ]);
      }, graceMs);
      if (!drained || !runSettled) options.onUndrained?.(graceMs, true);
    }
    throw raceWinner.error;
  } finally {
    activeRuns.delete(sink);
    if (activeRuns.size === 0) {
      process.removeListener("unhandledRejection", onHostUnhandledRejection);
      process.removeListener("uncaughtException", onHostUncaughtException);
    }
  }
}
