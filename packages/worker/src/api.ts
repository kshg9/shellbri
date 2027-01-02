import {
  AuthorizationError,
  CimdFetchError,
} from "@cloudflare/workers-oauth-provider";
import { randomToken, sha256Base64Url } from "./crypto";
import { getDeviceStatus, notifyDeviceRevoked } from "./device-runtime";
import {
  decidePairing,
  findPendingPairing,
  formatUserCode,
  listActiveDeviceIds,
  listDevices,
  listPortalsForUser,
  normalizeUserCode,
  revokeAllDevices,
  revokeDeviceForUser,
  type Portal,
} from "./devices";
import { hasValidOrigin, jsonResponse, readJsonObject } from "./html";
import { isAdminIdentity } from "./invites";
import {
  buildAuthorizeUrl,
  configuredProviders,
  isProviderConfigured,
  providerLabel,
  type Provider,
} from "./providers";
import { clearSessionCookie, deleteSession, getSessionUser } from "./session";
import { userProps } from "./auth";

function apiError(code: string, message: string, status = 400): Response {
  return jsonResponse({ error: code, message }, status);
}

/** GET /api/session: current console user, configured providers, and MCP URL. */
export async function handleApiSession(request: Request, env: Env): Promise<Response> {
  const user = await getSessionUser(request, env);
  return jsonResponse({
    user: user
      ? { login: user.login, provider: user.provider, isAdmin: isAdminIdentity(user, env) }
      : null,
    providers: configuredProviders(env),
    mcpUrl: env.MCP_RESOURCE,
  });
}

/** POST /api/logout: clear the browser session. */
export async function handleApiLogout(request: Request, env: Env): Promise<Response> {
  if (!hasValidOrigin(request)) return apiError("invalid_origin", "The request origin did not match.", 403);
  await deleteSession(request, env);
  const headers = new Headers();
  headers.append("Set-Cookie", clearSessionCookie(request));
  return jsonResponse({ ok: true }, 200, headers);
}

/** GET /api/devices: paired devices and their portals with live online status. */
export async function handleApiDevices(request: Request, env: Env): Promise<Response> {
  const user = await getSessionUser(request, env);
  if (!user) return apiError("sign_in_required", "Sign in to manage devices.", 401);
  const [devices, allPortals] = await Promise.all([
    listDevices(env.DB, user.id),
    listPortalsForUser(env.DB, user.id),
  ]);
  const portalsByDevice = new Map<string, Portal[]>();
  for (const portal of allPortals) {
    const list = portalsByDevice.get(portal.deviceId);
    if (list) list.push(portal);
    else portalsByDevice.set(portal.deviceId, [portal]);
  }
  const entries = await Promise.all(
    devices.map(async (device) => {
      const devicePortals = portalsByDevice.get(device.id) ?? [];
      const [legacyStatus, portalStatuses] = await Promise.all([
        getDeviceStatus(env, device.id),
        Promise.all(
          devicePortals.map(async (portal) => {
            const status = await getDeviceStatus(env, device.id, portal.portalId);
            return {
              id: portal.portalId,
              name: portal.name,
              workspaceRoot: status.device?.workspaceRoots?.[0] || portal.workspaceRoot,
              online: status.online,
              lastSeenAt: status.lastSeenAt ?? portal.lastSeenAt,
            };
          })
        ),
      ]);
      const timestamps = [
        legacyStatus.lastSeenAt,
        device.lastSeenAt,
        ...portalStatuses.map((p) => p.lastSeenAt),
      ].filter((value): value is string => value !== null);
      timestamps.sort();
      const lastSeenAt = timestamps.length > 0 ? timestamps[timestamps.length - 1]! : null;
      return {
        id: device.id,
        name: device.name,
        platform: device.platform,
        createdAt: device.createdAt,
        online: legacyStatus.online || portalStatuses.some((p) => p.online),
        lastSeenAt,
        portals: portalStatuses,
      };
    })
  );
  return jsonResponse({ devices: entries });
}

/** POST /api/devices/:id/revoke: remove one device and close its socket. */
export async function handleApiRevokeDevice(
  request: Request,
  env: Env,
  deviceId: string
): Promise<Response> {
  if (!hasValidOrigin(request)) return apiError("invalid_origin", "The request origin did not match.", 403);
  const user = await getSessionUser(request, env);
  if (!user) return apiError("sign_in_required", "Sign in to manage devices.", 401);
  const revoked = await revokeDeviceForUser(env.DB, user.id, deviceId);
  if (revoked) await notifyDeviceRevoked(env, deviceId);
  return jsonResponse({ ok: true, revoked });
}

/** POST /api/devices/revoke-all: remove every device for this account. */
export async function handleApiRevokeAllDevices(request: Request, env: Env): Promise<Response> {
  if (!hasValidOrigin(request)) return apiError("invalid_origin", "The request origin did not match.", 403);
  const user = await getSessionUser(request, env);
  if (!user) return apiError("sign_in_required", "Sign in to manage devices.", 401);
  const ids = await listActiveDeviceIds(env.DB, user.id);
  await revokeAllDevices(env.DB, user.id);
  await Promise.all(ids.map((id) => notifyDeviceRevoked(env, id)));
  return jsonResponse({ ok: true, revoked: ids.length });
}

/** GET /api/device?code=&binding=: pending pairing details for the verification page. */
export async function handleApiDeviceInfo(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get("code") ?? "";
  const binding = url.searchParams.get("binding") ?? "";
  const normalized = normalizeUserCode(code);
  if (!normalized || !binding) {
    return apiError("invalid_request", "The link is missing a code or binding value.");
  }
  const pairing = await findPendingPairing(env, normalized, binding);
  if (!pairing) {
    return apiError(
      "invalid_code",
      "This pairing code is invalid, expired, or already used. Run shellbri connect again."
    );
  }
  const user = await getSessionUser(request, env);
  if (!user) return apiError("sign_in_required", "Sign in to approve this device.", 401);
  return jsonResponse({
    code: formatUserCode(normalized),
    deviceName: pairing.deviceName,
    platform: pairing.platform,
    expiresAt: pairing.expiresAt,
    user: { login: user.login, provider: user.provider },
  });
}

/** POST /api/device: approve or deny a pending pairing. */
export async function handleApiDeviceDecision(request: Request, env: Env): Promise<Response> {
  if (!hasValidOrigin(request)) return apiError("invalid_origin", "The request origin did not match.", 403);
  const body = await readJsonObject(request);
  if (!body) return apiError("invalid_request", "Expected a JSON body.");
  const code = typeof body.code === "string" ? body.code : "";
  const binding = typeof body.binding === "string" ? body.binding : "";
  const decision = body.decision;
  if (decision !== "approve" && decision !== "deny") {
    return apiError("invalid_request", "Choose approve or deny.");
  }
  const user = await getSessionUser(request, env);
  if (!user) return apiError("sign_in_required", "Sign in to approve this device.", 401);
  const pairing = await findPendingPairing(env, code, binding);
  if (!pairing) {
    return apiError(
      "invalid_code",
      "This pairing code is invalid, expired, or already used. Run shellbri connect again."
    );
  }
  const decided = await decidePairing(env, user.id, code, binding, decision);
  if (!decided) {
    return apiError("invalid_code", "This pairing code is no longer valid. Run shellbri connect again.");
  }
  return jsonResponse({ ok: true, decision });
}

/** GET /api/authorize?<oauth params>: consent details for the SolidJS consent page. */
export async function handleApiAuthorizeInfo(request: Request, env: Env): Promise<Response> {
  try {
    const oauth = env.OAUTH_PROVIDER;
    const authRequest = await oauth.parseAuthRequest(request);
    const details = await oauth.describeConsent(authRequest);
    const user = await getSessionUser(request, env);
    const providers = configuredProviders(env);
    if (!user && providers.length === 0) {
      return apiError("sign_in_unavailable", "No sign-in provider is configured yet.", 503);
    }
    const consent = await oauth.beginConsent(authRequest);
    return jsonResponse(
      {
        handle: consent.handle,
        clientName: details.clientName,
        clientDomain: details.clientDomain ?? null,
        redirectHost: details.redirectHost,
        redirectIsLoopback: details.redirectIsLoopback,
        scope: details.scope,
        user: user ? { login: user.login, provider: user.provider } : null,
        providers,
      },
      200,
      consent.headers
    );
  } catch (error) {
    return apiAuthError(error);
  }
}

/** POST /api/authorize: approve, deny, or continue to a provider. */
export async function handleApiAuthorizeDecision(request: Request, env: Env): Promise<Response> {
  if (!hasValidOrigin(request)) return apiError("invalid_origin", "The request origin did not match.", 403);
  const body = await readJsonObject(request);
  if (!body) return apiError("invalid_request", "Expected a JSON body.");
  const handle = typeof body.handle === "string" ? body.handle : "";
  const decision = body.decision;
  const scopes = Array.isArray(body.scopes) ? body.scopes.filter((s): s is string => typeof s === "string") : [];

  try {
    const oauth = env.OAUTH_PROVIDER;
    if (decision === "deny") {
      const denied = await oauth.denyConsent(request, handle);
      const location = denied.headers.get("Location");
      denied.headers.delete("Location");
      return jsonResponse({ redirect: location }, 200, denied.headers);
    }
    if (decision === "approve") {
      const user = await getSessionUser(request, env);
      if (!user) return apiError("sign_in_required", "Your sign-in session has expired. Start again from your app.", 401);
      const approved = await oauth.approveConsent(request, handle, { scope: scopes });
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: user.id,
        metadata: { provider: user.provider, login: user.login },
        scope: approved.request.scope,
        props: userProps(user),
      });
      approved.headers.delete("Location");
      return jsonResponse({ redirect: redirectTo }, 200, approved.headers);
    }
    if (decision !== "github" && decision !== "google") {
      return apiError("invalid_request", "The consent decision was not understood.");
    }
    const provider: Provider = decision;
    if (!isProviderConfigured(env, provider)) {
      return apiError("sign_in_unavailable", `${providerLabel(provider)} sign-in is not configured.`, 503);
    }
    const approved = await oauth.approveConsent(request, handle, { scope: scopes });
    const verifier = randomToken(32);
    const { state, headers } = await oauth.beginUpstream(approved.request, {
      data: { verifier, provider },
      headers: approved.headers,
    });
    const location = buildAuthorizeUrl(provider, env, {
      state,
      codeChallenge: await sha256Base64Url(verifier),
    });
    headers.delete("Location");
    return jsonResponse({ redirect: location }, 200, headers);
  } catch (error) {
    return apiAuthError(error);
  }
}

function apiAuthError(error: unknown): Response {
  if (error instanceof AuthorizationError) {
    if (error.redirectTo) return jsonResponse({ redirect: error.redirectTo });
    return apiError("authorization_error", error.description);
  }
  if (error instanceof CimdFetchError) {
    console.warn("Client metadata fetch failed", error.metadataUrl, error.detail);
    return apiError(
      "authorization_error",
      "This app could not be verified. Try starting again from your app."
    );
  }
  throw error;
}
