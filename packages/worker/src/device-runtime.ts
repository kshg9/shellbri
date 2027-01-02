import { textToolResult, type DeviceToolResult } from "@shellbri/protocol";
import type { DeviceSession, DeviceStatus } from "./device-session";

function stub(env: Env, deviceId: string): DurableObjectStub<DeviceSession> {
  const id = env.DEVICE_SESSION.idFromName(deviceId);
  return env.DEVICE_SESSION.get(id) as DurableObjectStub<DeviceSession>;
}

/** Live status of a device and its connected portals, or an offline fallback if unreachable. */
export async function getDeviceStatus(env: Env, deviceId: string): Promise<DeviceStatus> {
  try {
    return await stub(env, deviceId).status();
  } catch {
    return { online: false, lastSeenAt: null, device: null, legacy: null, portals: [] };
  }
}

/** Tell the device's Durable Object to close all open portal and legacy sockets. */
export async function notifyDeviceRevoked(env: Env, deviceId: string): Promise<void> {
  try {
    await stub(env, deviceId).revoke();
  } catch {
    // No live DO is fine; D1's revoked_at stops any future connection.
  }
}

export interface CallDeviceToolOptions {
  /** Target portal id, or null/undefined for a legacy daemon without a portal id. */
  portalId?: string | null | undefined;
  /** Caller-supplied call id; generated when omitted. */
  id?: string | undefined;
  /** MCP request abort signal; cancels the device call when aborted. */
  signal?: AbortSignal | undefined;
  /** Keeps disconnect-triggered cancellation alive after the response ends. */
  waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
}

/**
 * Forward a tool call to a live device/portal and wait for its result. The DO
 * reports device failures as an error value, so this never rejects for device
 * problems; it only rejects if the DO itself is unreachable.
 */
export async function callDeviceTool(
  env: Env,
  deviceId: string,
  tool: string,
  args: unknown,
  timeoutMs: number,
  options: CallDeviceToolOptions = {}
): Promise<DeviceToolResult> {
  const signal = options.signal;
  if (signal?.aborted) {
    return textToolResult("Cancelled: request aborted.", true);
  }

  const callId = options.id ?? crypto.randomUUID();
  const device = stub(env, deviceId);
  let cancelPromise: Promise<unknown> | undefined;
  const onAbort = (): void => {
    cancelPromise = device.cancelCall(callId, "client cancelled").catch(() => undefined);
    options.waitUntil?.(cancelPromise);
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const outcome = (await device.callTool(
      tool,
      args,
      timeoutMs,
      callId,
      options.portalId ?? null
    )) as
      | { ok: true; result: DeviceToolResult }
      | { ok: false; error: string };
    if (cancelPromise !== undefined) await cancelPromise;
    if (outcome.ok) return outcome.result;
    if (outcome.error.startsWith("Cancelled:")) {
      return textToolResult(outcome.error, true);
    }
    throw new Error(outcome.error);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}
