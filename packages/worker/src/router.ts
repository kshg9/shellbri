import {
  handleAdminInviteRevokeApi,
  handleAdminInvitesCreateApi,
  handleAdminInvitesListApi,
  handleAdminUserRevokeApi,
} from "./admin";
import {
  handleApiAuthorizeDecision,
  handleApiAuthorizeInfo,
  handleApiDeviceDecision,
  handleApiDeviceInfo,
  handleApiDevices,
  handleApiLogout,
  handleApiRevokeAllDevices,
  handleApiRevokeDevice,
  handleApiSession,
} from "./api";
import { providerCallback } from "./auth";
import { handleDeviceWebSocket, pollDevice, revokeDevice, startDevice } from "./devices";
import { jsonResponse, redirectResponse, textResponse } from "./html";
import { startConsoleLogin } from "./login";

function methodNotAllowed(allow: string): Response {
  return new Response("Method not allowed\n", {
    status: 405,
    headers: { Allow: allow, "Content-Type": "text/plain; charset=utf-8" },
  });
}

/** Every route except /mcp and the OAuth provider's own endpoints. */
export async function handleDefaultRequest(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url);
  const method = request.method;

  // JSON API used by the SolidJS console.
  if (pathname === "/api/session") {
    if (method !== "GET") return methodNotAllowed("GET");
    return handleApiSession(request, env);
  }
  if (pathname === "/api/logout") {
    if (method !== "POST") return methodNotAllowed("POST");
    return handleApiLogout(request, env);
  }
  if (pathname === "/api/devices") {
    if (method !== "GET") return methodNotAllowed("GET");
    return handleApiDevices(request, env);
  }
  if (pathname === "/api/devices/revoke-all") {
    if (method !== "POST") return methodNotAllowed("POST");
    return handleApiRevokeAllDevices(request, env);
  }
  const apiRevokeMatch = /^\/api\/devices\/([^/]+)\/revoke$/.exec(pathname);
  if (apiRevokeMatch) {
    if (method !== "POST") return methodNotAllowed("POST");
    return handleApiRevokeDevice(request, env, decodeURIComponent(apiRevokeMatch[1]!));
  }
  if (pathname === "/api/device") {
    if (method === "GET") return handleApiDeviceInfo(request, env);
    if (method === "POST") return handleApiDeviceDecision(request, env);
    return methodNotAllowed("GET, POST");
  }
  if (pathname === "/api/authorize") {
    if (method === "GET") return handleApiAuthorizeInfo(request, env);
    if (method === "POST") return handleApiAuthorizeDecision(request, env);
    return methodNotAllowed("GET, POST");
  }
  if (pathname === "/api/admin/invites") {
    if (method === "GET") return handleAdminInvitesListApi(request, env);
    if (method === "POST") return handleAdminInvitesCreateApi(request, env);
    return methodNotAllowed("GET, POST");
  }
  const apiRevokeInviteMatch = /^\/api\/admin\/invites\/([^/]+)\/revoke$/.exec(pathname);
  if (apiRevokeInviteMatch) {
    if (method !== "POST") return methodNotAllowed("POST");
    return handleAdminInviteRevokeApi(request, env, decodeURIComponent(apiRevokeInviteMatch[1]!));
  }
  const apiRevokeUserMatch = /^\/api\/admin\/users\/([^/]+)\/revoke$/.exec(pathname);
  if (apiRevokeUserMatch) {
    if (method !== "POST") return methodNotAllowed("POST");
    return handleAdminUserRevokeApi(request, env, decodeURIComponent(apiRevokeUserMatch[1]!));
  }
  if (pathname.startsWith("/api/")) {
    return jsonResponse({ error: "not_found", message: "Unknown API route." }, 404);
  }

  // Short invite links: /invite/<token> -> /login?invite=<token>
  const inviteMatch = /^\/invite\/([^/]+)$/.exec(pathname);
  if (inviteMatch) {
    if (method !== "GET") return methodNotAllowed("GET");
    const token = decodeURIComponent(inviteMatch[1]!);
    return redirectResponse(`/login?invite=${encodeURIComponent(token)}`);
  }

  // Console login start and provider callbacks (shared with MCP consent).
  if (pathname === "/login/github") {
    if (method !== "GET") return methodNotAllowed("GET");
    return startConsoleLogin(request, env, "github");
  }
  if (pathname === "/login/google") {
    if (method !== "GET") return methodNotAllowed("GET");
    return startConsoleLogin(request, env, "google");
  }
  if (pathname === "/auth/github/callback") {
    if (method !== "GET") return methodNotAllowed("GET");
    return providerCallback(request, env, "github");
  }
  if (pathname === "/auth/google/callback") {
    if (method !== "GET") return methodNotAllowed("GET");
    return providerCallback(request, env, "google");
  }

  // CLI pairing API and device WebSocket.
  if (pathname === "/device/ws") {
    if (method !== "GET") return methodNotAllowed("GET");
    return handleDeviceWebSocket(request, env);
  }
  if (pathname === "/device/start") {
    if (method !== "POST") return methodNotAllowed("POST");
    return startDevice(request, env);
  }
  if (pathname === "/device/poll") {
    if (method !== "POST") return methodNotAllowed("POST");
    return pollDevice(request, env);
  }
  if (pathname === "/device/revoke") {
    if (method !== "POST") return methodNotAllowed("POST");
    return revokeDevice(request, env);
  }

  // Everything else is the SolidJS SPA (static assets with SPA fallback).
  if (method === "GET" || method === "HEAD") {
    return env.ASSETS.fetch(request);
  }
  return textResponse("Not found\n", 404);
}
