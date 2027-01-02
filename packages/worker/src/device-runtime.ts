import { textToolResult, type DeviceToolResult } from "@shellbri/protocol";
import type { DeviceSession, DeviceStatus } from "./device-session";

/** Durable Object name key: `<deviceId>:<portalId>` for portals, `<deviceId>` for legacy daemons. */
export function sessionDoKey(deviceId: string, portalId?: string | null): string {
  return portalId ? `${deviceId}:${portalId}` : deviceId;
}

function stub(env: Env, doKey: string): DurableObjectStub<DeviceSession> {
  const id = env.DEVICE_SESSION.idFromName(doKey);
  return env.DEVICE_SESSION.get(id) as DurableObjectStub<DeviceSession>;
}

/** Live status of a device or portal, or an offline fallback if the DO is unreachable. */
export async function getDeviceStatus(
  env: Env,
  deviceId: string,
  portalId?: string | null
): Promise<DeviceStatus> {
  try {
    return await stub(env, sessionDoKey(deviceId, portalId)).status();
  } catch {
    return { online: false, lastSeenAt: null, device: null };
  }
}

/**
 * Tell the device's legacy DO and all of its portal DOs to close their sockets
 * because the credential was revoked. Pass `portalIds` if the caller already
 * queried them (e.g. before cascading user deletion).
 */
export async function notifyDeviceRevoked(
  env: Env,
  deviceId: string,
  portalIds?: string[]
): Promise<void> {
  let ids = portalIds;
  if (ids === undefined) {
    try {
      const result = await env.DB.prepare("SELECT portal_id FROM portals WHERE device_id = ?")
        .bind(deviceId)
        .all<{ portal_id: string }>();
      ids = result.results.map((row) => row.portal_id);
    } catch {
      ids = [];
    }
  }
  const keys = [deviceId, ...ids.map((portalId) => sessionDoKey(deviceId, portalId))];
  await Promise.allSettled(
    keys.map(async (key) => {
      try {
        await stub(env, key).revoke();
      } catch {
        // No live DO is fine; D1's revoked_at stops any future connection.
      }
    })
  );
}

export interface CallDeviceToolOptions {
  /** Caller-supplied call id; generated when omitted. */
  id?: string | undefined;
  /** MCP request abort signal; cancels the device call when aborted. */
  signal?: AbortSignal | undefined;
  /** Keeps disconnect-triggered cancellation alive after the response ends. */
  waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
}

/**
 * Forward a tool call to a live device and wait for its result. The DO reports
 * device failures as an error value, so this never rejects for device problems;
 * it only rejects if the DO itself is unreachable.
 */
export async function callDeviceTool(
  env: Env,
  doKey: string,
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
  const device = stub(env, doKey);
  let cancelPromise: Promise<unknown> | undefined;
  const onAbort = (): void => {
    cancelPromise = device.cancelCall(callId, "client cancelled").catch(() => undefined);
    options.waitUntil?.(cancelPromise);
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const outcome = (await device.callTool(tool, args, timeoutMs, callId)) as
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
