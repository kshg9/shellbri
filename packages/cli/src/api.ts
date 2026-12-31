import crypto from "node:crypto";
import { CLI_CLIENT_ID } from "@shellbri/protocol";

export interface StartResponse {
  user_code: string;
  device_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
}

export interface PendingResponse {
  status: "pending";
  interval: number;
}

export interface ApprovedResponse {
  status: "approved";
  device_id: string;
  credential: string;
  name: string;
  platform: string;
  protocol_version: number;
}

export type PollResponse = PendingResponse | ApprovedResponse;

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
  }
}

function base64url(buffer: Buffer): string {
  return buffer.toString("base64url");
}

export function createPkce(): { verifier: string; challenge: string } {
  const verifier = base64url(crypto.randomBytes(32));
  const challenge = base64url(crypto.createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export function normalizeOrigin(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error(`Invalid server URL: ${input}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Server URL must start with http:// or https://.");
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Use the server origin only, for example http://localhost:8787.");
  }
  return url.origin;
}

async function postJson<T>(
  origin: string,
  path: string,
  body: unknown,
  extraHeaders: Record<string, string> = {}
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${origin}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...extraHeaders,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not reach ${origin}: ${message}`);
  }

  if (!response.ok) {
    let code = "http_error";
    let description = `HTTP ${response.status}`;
    try {
      const data = (await response.json()) as {
        error?: unknown;
        error_description?: unknown;
      };
      if (typeof data.error === "string") code = data.error;
      if (typeof data.error_description === "string") description = data.error_description;
    } catch {
      // Keep the HTTP status fallback.
    }
    throw new ApiError(code, description, response.status);
  }

  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export function startDevice(
  origin: string,
  input: { name: string; platform: string; protocolVersion: number; codeChallenge: string }
): Promise<StartResponse> {
  return postJson<StartResponse>(origin, "/device/start", {
    client_id: CLI_CLIENT_ID,
    name: input.name,
    platform: input.platform,
    protocolVersion: input.protocolVersion,
    code_challenge: input.codeChallenge,
  });
}

export function pollDevice(
  origin: string,
  deviceCode: string,
  codeVerifier: string
): Promise<PollResponse> {
  return postJson<PollResponse>(origin, "/device/poll", {
    device_code: deviceCode,
    code_verifier: codeVerifier,
  });
}

export function revokeCredential(origin: string, credential: string): Promise<void> {
  return postJson<void>(
    origin,
    "/device/revoke",
    {},
    { Authorization: `Bearer ${credential}` }
  );
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
