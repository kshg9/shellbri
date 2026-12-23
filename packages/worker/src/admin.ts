// Admin-only routes for managing invite links and registered users.
// Access is gated to the instance owner (ADMIN_GITHUB_ID or ADMIN_GITHUB_LOGIN).

import { notifyDeviceRevoked } from "./device-runtime";
import { listActiveDeviceIds } from "./devices";
import { jsonResponse } from "./html";
import {
  createInvite,
  isAdminIdentity,
  isInviteOnly,
  listInvites,
  maxUsersLimit,
  revokeInvite,
  type InviteExpiryPreset,
} from "./invites";
import { getSessionUser } from "./session";
import { deleteUser, listUsers, type User } from "./users";

const VALID_EXPIRY = new Set<InviteExpiryPreset>(["24h", "7d"]);

function hasValidOrigin(request: Request): boolean {
  const origin = request.headers.get("Origin");
  return origin !== null && origin === new URL(request.url).origin;
}

async function requireAdminApi(
  request: Request,
  env: Env,
): Promise<{ ok: true; user: User } | { ok: false; response: Response }> {
  const user = await getSessionUser(request, env);
  if (!user) {
    return {
      ok: false,
      response: jsonResponse({ error: "unauthorized", message: "Sign in required." }, 401),
    };
  }
  if (!isAdminIdentity(user, env)) {
    return {
      ok: false,
      response: jsonResponse({ error: "forbidden", message: "Admin access required." }, 403),
    };
  }
  return { ok: true, user };
}

/** GET /api/admin/invites: list issued invite links and registered users. */
export async function handleAdminInvitesListApi(request: Request, env: Env): Promise<Response> {
  const auth = await requireAdminApi(request, env);
  if (!auth.ok) return auth.response;

  const [invites, users] = await Promise.all([listInvites(env.DB), listUsers(env.DB)]);
  const origin = new URL(request.url).origin;
  return jsonResponse({
    user: {
      id: auth.user.id,
      login: auth.user.login,
      email: auth.user.email,
      provider: auth.user.provider,
      isAdmin: true,
    },
    origin,
    inviteOnly: isInviteOnly(env),
    maxUsers: maxUsersLimit(env),
    invites,
    users,
  });
}

/** POST /api/admin/invites: create a new expiring invite link (max 7d). */
export async function handleAdminInvitesCreateApi(request: Request, env: Env): Promise<Response> {
  if (!hasValidOrigin(request)) {
    return jsonResponse({ error: "invalid_origin", message: "The request origin did not match." }, 403);
  }
  const auth = await requireAdminApi(request, env);
  if (!auth.ok) return auth.response;

  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await request.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    // Allow empty body with defaults.
  }

  const rawLabel =
    typeof body.label === "string"
      ? body.label
      : typeof body.note === "string"
        ? body.note
        : "";
  const label = rawLabel.trim().slice(0, 120);

  let maxUses: number | null = 1;
  if (body.maxUses === null || body.maxUses === "unlimited") {
    maxUses = null;
  } else if (
    typeof body.maxUses === "number" &&
    Number.isInteger(body.maxUses) &&
    body.maxUses >= 1 &&
    body.maxUses <= 100
  ) {
    maxUses = body.maxUses;
  } else if (typeof body.maxUses === "string") {
    const parsed = Number.parseInt(body.maxUses, 10);
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 100) maxUses = parsed;
  }

  const rawExpiry =
    typeof body.expiresIn === "string"
      ? body.expiresIn
      : typeof body.expiry === "string"
        ? body.expiry
        : "7d";
  const expiresIn: InviteExpiryPreset = VALID_EXPIRY.has(rawExpiry as InviteExpiryPreset)
    ? (rawExpiry as InviteExpiryPreset)
    : "7d";

  const created = await createInvite(env.DB, {
    note: label || null,
    maxUses,
    expiresIn,
  });
  const origin = new URL(request.url).origin;
  return jsonResponse(
    {
      ok: true,
      invite: created.invite,
      url: `${origin}/invite/${created.token}`,
    },
    201,
  );
}

/** POST /api/admin/invites/:id/revoke: delete an invite link by its token_hash id. */
export async function handleAdminInviteRevokeApi(
  request: Request,
  env: Env,
  inviteId: string,
): Promise<Response> {
  if (!hasValidOrigin(request)) {
    return jsonResponse({ error: "invalid_origin", message: "The request origin did not match." }, 403);
  }
  const auth = await requireAdminApi(request, env);
  if (!auth.ok) return auth.response;

  const revoked = await revokeInvite(env.DB, inviteId);
  return jsonResponse({ ok: true, revoked });
}

/** POST /api/admin/users/:id/revoke: delete a user and disconnect their paired devices. */
export async function handleAdminUserRevokeApi(
  request: Request,
  env: Env,
  targetUserId: string,
): Promise<Response> {
  if (!hasValidOrigin(request)) {
    return jsonResponse({ error: "invalid_origin", message: "The request origin did not match." }, 403);
  }
  const auth = await requireAdminApi(request, env);
  if (!auth.ok) return auth.response;

  if (targetUserId === auth.user.id) {
    return jsonResponse(
      { error: "invalid_request", message: "You cannot revoke your own admin account." },
      400,
    );
  }
  const deviceIds = await listActiveDeviceIds(env.DB, targetUserId);
  const deleted = await deleteUser(env.DB, targetUserId);
  if (deleted && deviceIds.length > 0) {
    await Promise.all(deviceIds.map((id) => notifyDeviceRevoked(env, id)));
  }
  return jsonResponse({ ok: true, deleted });
}
