import type { DeviceToolResult } from "@shellbri/protocol";
import type { DeviceSession, DeviceStatus } from "./device-session";

function stub(env: Env, deviceId: string): DurableObjectStub<DeviceSession> {
  const id = env.DEVICE_SESSION.idFromName(deviceId);
  return env.DEVICE_SESSION.get(id) as DurableObjectStub<DeviceSession>;
}

/** Live status of a device, or an offline fallback if the DO is unreachable. */
export async function getDeviceStatus(env: Env, deviceId: string): Promise<DeviceStatus> {
  try {
    return await stub(env, deviceId).status();
  } catch {
    return { online: false, lastSeenAt: null, device: null };
  }
}

/** Tell the device's DO to close its socket because the credential was revoked. */
export async function notifyDeviceRevoked(env: Env, deviceId: string): Promise<void> {
  try {
    await stub(env, deviceId).revoke();
  } catch {
    // No live DO is fine; D1's revoked_at stops any future connection.
  }
}

/**
 * Forward a tool call to a live device and wait for its result. The DO reports
 * device failures as an error value, so this never rejects for device problems;
 * it only rejects if the DO itself is unreachable.
 */
export async function callDeviceTool(
  env: Env,
  deviceId: string,
  tool: string,
  args: unknown,
  timeoutMs: number
): Promise<DeviceToolResult> {
  const outcome = (await stub(env, deviceId).callTool(tool, args, timeoutMs)) as
    | { ok: true; result: DeviceToolResult }
    | { ok: false; error: string };
  if (outcome.ok) return outcome.result;
  throw new Error(outcome.error);
}
