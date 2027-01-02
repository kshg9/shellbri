import crypto from "node:crypto";

export const DEFAULT_BUSY_TTL_MS = 10 * 60 * 1000;

export interface BusySnapshot {
  note: string;
  startedAt: number;
  lastTouchedAt: number;
  inFlight: number;
  ago: string;
}

export interface BusyCallGuard {
  /** True when the project is not busy or the caller passed the matching lockId. */
  matching: boolean;
  /** Present when busy and the caller did not pass the matching lockId. */
  busy: { note: string; ago: string } | null;
  /** Must be called when the tool call completes (safe to call once). */
  release: () => void;
}

interface ActiveBusyState {
  note: string;
  lockId: string;
  startedAt: number;
  lastTouchedAt: number;
  inFlight: number;
}

/** Formats an elapsed duration as a compact human-readable string (e.g. "12s", "3m 10s"). */
export function formatElapsed(ms: number): string {
  const clamped = Math.max(0, Math.floor(ms / 1000));
  if (clamped < 1) return "<1s";
  if (clamped < 60) return `${clamped}s`;
  const minutes = Math.floor(clamped / 60);
  const seconds = clamped % 60;
  if (minutes < 60) {
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * In-memory per-portal busy sign.
 *
 * - Only one active sign per portal.
 * - Expires after `ttlMs` (default 10 minutes) with no call carrying its lockId.
 * - Never expires while a call carrying its lockId is still in flight.
 * - Never exposes the lockId in errors or snapshots.
 */
export class BusySign {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private state: ActiveBusyState | null = null;

  constructor(options: { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_BUSY_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  private active(): ActiveBusyState | null {
    const state = this.state;
    if (!state) return null;
    if (state.inFlight === 0 && this.now() - state.lastTouchedAt >= this.ttlMs) {
      this.state = null;
      return null;
    }
    return state;
  }

  /** Returns the active busy snapshot (without lockId), or null if idle/expired. */
  getSnapshot(): BusySnapshot | null {
    const state = this.active();
    if (!state) return null;
    return {
      note: state.note,
      startedAt: state.startedAt,
      lastTouchedAt: state.lastTouchedAt,
      inFlight: state.inFlight,
      ago: formatElapsed(this.now() - state.startedAt),
    };
  }

  startWork(
    note: string
  ): { ok: true; lockId: string; note: string } | { ok: false; error: string } {
    const current = this.active();
    if (current) {
      const ago = formatElapsed(this.now() - current.startedAt);
      return {
        ok: false,
        error: `Project is already busy: "${current.note}" (started ${ago} ago).`,
      };
    }
    const now = this.now();
    const lockId = crypto.randomBytes(16).toString("hex");
    this.state = {
      note,
      lockId,
      startedAt: now,
      lastTouchedAt: now,
      inFlight: 0,
    };
    return { ok: true, lockId, note };
  }

  finishWork(
    lockId?: string,
    force?: boolean
  ): { ok: true; message: string } | { ok: false; error: string } {
    const current = this.active();
    if (!current) {
      return { ok: true, message: "Project is not marked busy." };
    }
    if (force === true) {
      this.state = null;
      return { ok: true, message: `Cleared busy sign (forced): "${current.note}".` };
    }
    if (lockId !== undefined && timingSafeEqualString(lockId, current.lockId)) {
      this.state = null;
      return { ok: true, message: `Cleared busy sign: "${current.note}".` };
    }
    const ago = formatElapsed(this.now() - current.startedAt);
    return {
      ok: false,
      error: `Cannot clear busy sign: lockId does not match (current note: "${current.note}", started ${ago} ago).`,
    };
  }

  /**
   * Checks a tool call against the busy sign. If the call carries the matching
   * lockId, tracks it as in-flight so the sign will not expire while it runs.
   */
  beginCall(lockId?: string): BusyCallGuard {
    const current = this.active();
    if (!current) {
      return { matching: true, busy: null, release: () => undefined };
    }
    if (lockId !== undefined && timingSafeEqualString(lockId, current.lockId)) {
      current.inFlight += 1;
      current.lastTouchedAt = this.now();
      let released = false;
      return {
        matching: true,
        busy: null,
        release: () => {
          if (released) return;
          released = true;
          if (this.state === current) {
            current.inFlight = Math.max(0, current.inFlight - 1);
            current.lastTouchedAt = this.now();
          }
        },
      };
    }
    const ago = formatElapsed(this.now() - current.startedAt);
    return {
      matching: false,
      busy: { note: current.note, ago },
      release: () => undefined,
    };
  }
}
