import { CLI_CLIENT_ID, PORTAL_ID_REGEX } from "@shellbri/protocol";
import { randomToken, sha256Base64Url, sha256Hex } from "./crypto";
import { jsonResponse, readJsonObject } from "./html";
import { notifyDeviceRevoked, sessionDoKey } from "./device-runtime";

// No 0/O/1/I, so codes are easy to read out loud.
const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const USER_CODE_LENGTH = 8;
const PAIRING_TTL_SECONDS = 10 * 60;
export const POLL_INTERVAL_SECONDS = 2;

export interface Device {
  id: string;
  name: string;
  platform: string;
  protocolVersion: number;
  createdAt: string;
  lastSeenAt: string | null;
}

export interface Portal {
  deviceId: string;
  portalId: string;
  name: string;
  workspaceRoot: string;
  createdAt: string;
  lastSeenAt: string | null;
}

export interface PendingPairing {
  deviceName: string;
  platform: string;
  expiresAt: string;
}

interface DeviceRow {
  id: string;
  name: string;
  platform: string;
  protocol_version: number;
  created_at: string;
  last_seen_at: string | null;
}

interface PairingRow {
  code_challenge: string;
  device_name: string;
  platform: string;
  protocol_version: number;
  user_id: string | null;
  approved_at: string | null;
  denied_at: string | null;
  expires_at: string;
}

function generateUserCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(USER_CODE_LENGTH));
  let code = "";
  for (const byte of bytes) {
    code += USER_CODE_ALPHABET.charAt(byte % USER_CODE_ALPHABET.length);
  }
  return code;
}

export function normalizeUserCode(input: string): string | null {
  const cleaned = input.replace(/[-\s]/g, "").toUpperCase();
  if (cleaned.length !== USER_CODE_LENGTH) return null;
  for (const char of cleaned) {
    if (!USER_CODE_ALPHABET.includes(char)) return null;
  }
  return cleaned;
}

export function formatUserCode(normalized: string): string {
  return `${normalized.slice(0, 4)}-${normalized.slice(4)}`;
}

function apiError(error: string, description: string, status = 400): Response {
  return jsonResponse({ error, error_description: description }, status);
}

function isUniqueConstraint(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}

async function allowDeviceStart(request: Request, env: Env): Promise<boolean> {
  if (!env.DEVICE_START_LIMITER) return true;
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const { success } = await env.DEVICE_START_LIMITER.limit({ key: `device-start:${ip}` });
  return success;
}

/** POST /device/start: create a pending pairing and return the CLI's secrets. */
export async function startDevice(request: Request, env: Env): Promise<Response> {
  if (!(await allowDeviceStart(request, env))) {
    return apiError(
      "too_many_requests",
      "Too many device pairing attempts. Wait a few minutes and try again.",
      429
    );
  }
  const body = await readJsonObject(request);
  if (!body) return apiError("invalid_request", "Expected a JSON body.");
  if (body.client_id !== CLI_CLIENT_ID) {
    return apiError("invalid_client", `client_id must be ${CLI_CLIENT_ID}.`);
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  const platform = typeof body.platform === "string" ? body.platform.trim() : "";
  const protocolVersion = body.protocolVersion;
  const codeChallenge = typeof body.code_challenge === "string" ? body.code_challenge : "";

  if (name.length < 1 || name.length > 100) {
    return apiError("invalid_request", "name must be 1-100 characters.");
  }
  if (platform.length < 1 || platform.length > 100) {
    return apiError("invalid_request", "platform must be 1-100 characters.");
  }
  if (
    typeof protocolVersion !== "number" ||
    !Number.isInteger(protocolVersion) ||
    protocolVersion < 1 ||
    protocolVersion > 10
  ) {
    return apiError("invalid_request", "protocolVersion must be a small positive integer.");
  }
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
    return apiError("invalid_request", "code_challenge must be a base64url S256 challenge.");
  }

  const deviceCode = randomToken(32);
  const deviceCodeHash = await sha256Hex(deviceCode);
  const binding = randomToken(32);
  const bindingHash = await sha256Hex(binding);
  const now = new Date();
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + PAIRING_TTL_SECONDS * 1000).toISOString();

  // Prune expired abandoned pairing rows so uncompleted pairings cannot fill D1.
  await env.DB.prepare("DELETE FROM pairing_codes WHERE expires_at <= ?").bind(createdAt).run();

  let formattedCode = "";
  for (let attempt = 0; attempt < 5 && !formattedCode; attempt++) {
    const normalizedCode = generateUserCode();
    const codeHash = await sha256Hex(normalizedCode);
    try {
      await env.DB.prepare(
        `INSERT INTO pairing_codes
           (code_hash, device_code_hash, binding_hash, code_challenge,
            device_name, platform, protocol_version, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          codeHash,
          deviceCodeHash,
          bindingHash,
          codeChallenge,
          name,
          platform,
          protocolVersion,
          expiresAt,
          createdAt
        )
        .run();
      formattedCode = formatUserCode(normalizedCode);
    } catch (error) {
      if (!isUniqueConstraint(error)) throw error;
    }
  }
  if (!formattedCode) {
    return apiError("server_error", "Could not allocate a pairing code.", 500);
  }

  const verification = new URL("/device", request.url);
  verification.searchParams.set("code", formattedCode);
  verification.searchParams.set("binding", binding);

  return jsonResponse({
    user_code: formattedCode,
    device_code: deviceCode,
    verification_uri: verification.toString(),
    expires_in: PAIRING_TTL_SECONDS,
    interval: POLL_INTERVAL_SECONDS,
  });
}

/** Looks up a pending pairing by the user-visible code and browser-binding nonce. */
export async function findPendingPairing(
  env: Env,
  code: string,
  binding: string
): Promise<PendingPairing | null> {
  const normalized = normalizeUserCode(code);
  if (!normalized || !binding) return null;

  const codeHash = await sha256Hex(normalized);
  const bindingHash = await sha256Hex(binding);
  const row = await env.DB.prepare(
    `SELECT device_name, platform, expires_at, approved_at, denied_at, user_id
       FROM pairing_codes
      WHERE code_hash = ? AND binding_hash = ?`
  )
    .bind(codeHash, bindingHash)
    .first<{
      device_name: string;
      platform: string;
      expires_at: string;
      approved_at: string | null;
      denied_at: string | null;
      user_id: string | null;
    }>();

  if (!row) return null;
  if (row.approved_at || row.denied_at || row.user_id) return null;
  if (row.expires_at <= new Date().toISOString()) return null;

  return {
    deviceName: row.device_name,
    platform: row.platform,
    expiresAt: row.expires_at,
  };
}

/** POST /device: the signed-in user approves or denies a pending pairing. */
export async function decidePairing(
  env: Env,
  userId: string,
  code: string,
  binding: string,
  decision: "approve" | "deny"
): Promise<boolean> {
  const normalized = normalizeUserCode(code);
  if (!normalized || !binding) return false;

  const codeHash = await sha256Hex(normalized);
  const bindingHash = await sha256Hex(binding);
  const now = new Date().toISOString();

  const result =
    decision === "approve"
      ? await env.DB.prepare(
          `UPDATE pairing_codes
              SET user_id = ?, approved_at = ?
            WHERE code_hash = ? AND binding_hash = ?
              AND approved_at IS NULL AND denied_at IS NULL AND expires_at > ?`
        )
          .bind(userId, now, codeHash, bindingHash, now)
          .run()
      : await env.DB.prepare(
          `UPDATE pairing_codes
              SET denied_at = ?
            WHERE code_hash = ? AND binding_hash = ?
              AND approved_at IS NULL AND denied_at IS NULL AND expires_at > ?`
        )
          .bind(now, codeHash, bindingHash, now)
          .run();

  return result.meta.changes === 1;
}

/** POST /device/poll: the CLI asks whether its pairing was approved. */
export async function pollDevice(request: Request, env: Env): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body) return apiError("invalid_request", "Expected a JSON body.");

  const deviceCode = typeof body.device_code === "string" ? body.device_code : "";
  const codeVerifier = typeof body.code_verifier === "string" ? body.code_verifier : "";
  if (!deviceCode || !codeVerifier) {
    return apiError("invalid_request", "device_code and code_verifier are required.");
  }

  const deviceCodeHash = await sha256Hex(deviceCode);
  const row = await env.DB.prepare(
    `SELECT code_challenge, device_name, platform, protocol_version,
            user_id, approved_at, denied_at, expires_at
       FROM pairing_codes
      WHERE device_code_hash = ?`
  )
    .bind(deviceCodeHash)
    .first<PairingRow>();

  if (!row) {
    return apiError("invalid_device_code", "This pairing request was not found.");
  }

  const now = new Date().toISOString();
  if (row.expires_at <= now) {
    await env.DB.prepare("DELETE FROM pairing_codes WHERE device_code_hash = ?")
      .bind(deviceCodeHash)
      .run();
    return apiError("expired_token", "This pairing code has expired. Run shellbri connect again.");
  }
  if (row.denied_at) {
    await env.DB.prepare("DELETE FROM pairing_codes WHERE device_code_hash = ?")
      .bind(deviceCodeHash)
      .run();
    return apiError("access_denied", "The pairing request was denied.");
  }
  if (!row.approved_at || !row.user_id) {
    return jsonResponse({ status: "pending", interval: POLL_INTERVAL_SECONDS });
  }

  const challenge = await sha256Base64Url(codeVerifier);
  if (challenge !== row.code_challenge) {
    return apiError("invalid_grant", "The pairing verifier does not match.");
  }

  // Only one poll may claim an approved pairing, so retries cannot create two devices.
  const claim = await env.DB.prepare(
    `UPDATE pairing_codes
        SET claimed_at = ?
      WHERE device_code_hash = ? AND approved_at IS NOT NULL
        AND claimed_at IS NULL AND expires_at > ?`
  )
    .bind(now, deviceCodeHash, now)
    .run();
  if (claim.meta.changes !== 1) {
    return apiError("invalid_grant", "This pairing has already been claimed.");
  }

  const deviceId = crypto.randomUUID();
  const credential = randomToken(32);
  const tokenHash = await sha256Hex(credential);

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO devices
         (id, user_id, name, platform, token_hash, protocol_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      deviceId,
      row.user_id,
      row.device_name,
      row.platform,
      tokenHash,
      row.protocol_version,
      now
    ),
    env.DB.prepare("DELETE FROM pairing_codes WHERE device_code_hash = ?").bind(deviceCodeHash),
  ]);

  return jsonResponse({
    status: "approved",
    device_id: deviceId,
    credential,
    name: row.device_name,
    platform: row.platform,
    protocol_version: row.protocol_version,
  });
}

export interface AuthenticatedDevice {
  id: string;
  userId: string;
  name: string;
  platform: string;
  protocolVersion: number;
}

/**
 * Validates a device credential from an Authorization header. Returns null for
 * a missing, unknown, or revoked credential.
 */
export async function authenticateDevice(
  request: Request,
  env: Env
): Promise<AuthenticatedDevice | null> {
  const header = request.headers.get("Authorization");
  const match = header ? /^Bearer\s+(\S+)$/i.exec(header) : null;
  if (!match) return null;

  const tokenHash = await sha256Hex(match[1]!);
  const row = await env.DB.prepare(
    `SELECT id, user_id, name, platform, protocol_version, revoked_at
       FROM devices WHERE token_hash = ?`
  )
    .bind(tokenHash)
    .first<{
      id: string;
      user_id: string;
      name: string;
      platform: string;
      protocol_version: number;
      revoked_at: string | null;
    }>();

  if (!row || row.revoked_at) return null;
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    platform: row.platform,
    protocolVersion: row.protocol_version,
  };
}

/**
 * GET /device/ws: authenticate the daemon's credential, validate optional
 * portal metadata, then hand the WebSocket upgrade to the (device, portal)
 * Durable Object (or the legacy device Durable Object when no portal id is
 * sent). The credential itself never reaches the DO or appears in a URL.
 */
export async function handleDeviceWebSocket(request: Request, env: Env): Promise<Response> {
  const upgrade = request.headers.get("Upgrade");
  if (request.method !== "GET" || !upgrade || upgrade.toLowerCase() !== "websocket") {
    return apiError("invalid_request", "Expected a WebSocket upgrade request.", 426);
  }

  const device = await authenticateDevice(request, env);
  if (!device) {
    return apiError("invalid_token", "Unknown or revoked device credential.", 401);
  }

  const url = new URL(request.url);
  const rawPortalId = url.searchParams.get("portalId") ?? request.headers.get("X-Shellbri-Portal-Id");
  const rawPortalName =
    url.searchParams.get("portalName") ?? request.headers.get("X-Shellbri-Portal-Name");

  let portalId: string | null = null;
  let portalName: string | null = null;

  if (rawPortalId !== null) {
    const trimmedId = rawPortalId.trim();
    if (!PORTAL_ID_REGEX.test(trimmedId)) {
      return apiError(
        "invalid_request",
        "portalId must be 1-64 alphanumeric or hyphen characters."
      );
    }
    const trimmedName = rawPortalName !== null ? rawPortalName.trim() : "";
    if (trimmedName.length < 1 || trimmedName.length > 100) {
      return apiError("invalid_request", "portalName must be 1-100 characters.");
    }
    portalId = trimmedId;
    portalName = trimmedName;
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO portals (device_id, portal_id, name, workspace_root, created_at)
       VALUES (?, ?, ?, '', ?)
       ON CONFLICT (device_id, portal_id) DO UPDATE SET name = excluded.name`
    )
      .bind(device.id, portalId, portalName, now)
      .run();
  } else if (rawPortalName !== null) {
    return apiError("invalid_request", "portalName requires portalId.");
  }

  const headers = new Headers(request.headers);
  headers.set("X-Shellbri-Device-Id", device.id);
  if (portalId !== null && portalName !== null) {
    headers.set("X-Shellbri-Portal-Id", portalId);
    headers.set("X-Shellbri-Portal-Name", encodeURIComponent(portalName));
  } else {
    headers.delete("X-Shellbri-Portal-Id");
    headers.delete("X-Shellbri-Portal-Name");
  }
  headers.delete("Authorization");
  const forwarded = new Request(request, { headers });

  const id = env.DEVICE_SESSION.idFromName(sessionDoKey(device.id, portalId));
  return env.DEVICE_SESSION.get(id).fetch(forwarded);
}

/** POST /device/revoke: the CLI logs out using its saved device credential. */
export async function revokeDevice(request: Request, env: Env): Promise<Response> {
  const header = request.headers.get("Authorization");
  const match = header ? /^Bearer\s+(\S+)$/i.exec(header) : null;
  if (!match) {
    return apiError("invalid_token", "Missing device credential.", 401);
  }

  const tokenHash = await sha256Hex(match[1]!);
  const row = await env.DB.prepare(
    "SELECT id, revoked_at FROM devices WHERE token_hash = ?"
  )
    .bind(tokenHash)
    .first<{ id: string; revoked_at: string | null }>();

  if (!row) {
    return apiError("invalid_token", "Unknown device credential.", 401);
  }
  if (!row.revoked_at) {
    await env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), row.id)
      .run();
  }
  await notifyDeviceRevoked(env, row.id);

  return new Response(null, {
    status: 204,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

export async function listDevices(db: D1Database, userId: string): Promise<Device[]> {
  const result = await db
    .prepare(
      `SELECT id, name, platform, protocol_version, created_at, last_seen_at
         FROM devices
        WHERE user_id = ? AND revoked_at IS NULL
        ORDER BY created_at DESC`
    )
    .bind(userId)
    .all<DeviceRow>();

  return result.results.map((row) => ({
    id: row.id,
    name: row.name,
    platform: row.platform,
    protocolVersion: row.protocol_version,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
  }));
}

export async function revokeDeviceForUser(
  db: D1Database,
  userId: string,
  deviceId: string
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE devices SET revoked_at = ?
        WHERE id = ? AND user_id = ? AND revoked_at IS NULL`
    )
    .bind(new Date().toISOString(), deviceId, userId)
    .run();
  return result.meta.changes === 1;
}

export async function revokeAllDevices(db: D1Database, userId: string): Promise<number> {
  const result = await db
    .prepare("UPDATE devices SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
    .bind(new Date().toISOString(), userId)
    .run();
  return result.meta.changes;
}

/** Active (not revoked) device ids for a user, used before revoking all. */
export async function listActiveDeviceIds(db: D1Database, userId: string): Promise<string[]> {
  const result = await db
    .prepare("SELECT id FROM devices WHERE user_id = ? AND revoked_at IS NULL")
    .bind(userId)
    .all<{ id: string }>();
  return result.results.map((row) => row.id);
}

/** Portals registered under the given device ids, ordered by creation time. */
export async function listPortalsForUser(db: D1Database, userId: string): Promise<Portal[]> {
  const result = await db
    .prepare(
      `SELECT p.device_id, p.portal_id, p.name, p.workspace_root, p.created_at, p.last_seen_at
         FROM portals p
         JOIN devices d ON d.id = p.device_id
        WHERE d.user_id = ? AND d.revoked_at IS NULL
        ORDER BY p.created_at ASC`
    )
    .bind(userId)
    .all<{
      device_id: string;
      portal_id: string;
      name: string;
      workspace_root: string;
      created_at: string;
      last_seen_at: string | null;
    }>();

  return result.results.map((row) => ({
    deviceId: row.device_id,
    portalId: row.portal_id,
    name: row.name,
    workspaceRoot: row.workspace_root,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
  }));
}

/** Active devices and their portal ids for a user (used before cascading delete). */
export async function listActiveDevicePortals(
  db: D1Database,
  userId: string
): Promise<Array<{ deviceId: string; portalIds: string[] }>> {
  const [deviceIds, portals] = await Promise.all([
    listActiveDeviceIds(db, userId),
    listPortalsForUser(db, userId),
  ]);
  const byDevice = new Map<string, string[]>();
  for (const id of deviceIds) byDevice.set(id, []);
  for (const portal of portals) {
    byDevice.get(portal.deviceId)?.push(portal.portalId);
  }
  return Array.from(byDevice.entries()).map(([deviceId, portalIds]) => ({ deviceId, portalIds }));
}
