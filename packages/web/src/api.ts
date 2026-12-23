export interface SessionUser {
  id?: string;
  login: string;
  email?: string | null;
  provider: string;
  isAdmin?: boolean;
}

export interface AdminInvite {
  id: string;
  label: string;
  token: string | null;
  maxUses: number | null;
  uses: number;
  status: "active" | "redeemed";
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
}

export interface AdminUser {
  id: string;
  login: string;
  email: string | null;
  provider: string;
  createdAt: string;
}

export interface AdminInvitesData {
  user: SessionUser;
  origin: string;
  inviteOnly: boolean;
  maxUsers: number | null;
  invites: AdminInvite[];
  users: AdminUser[];
}

export interface SessionInfo {
  user: SessionUser | null;
  providers: string[];
  mcpUrl: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const response = await fetch(path, {
    credentials: "same-origin",
    ...init,
    headers,
  });
  const text = await response.text();
  let data: unknown = null;
  if (text.length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    const body = (data ?? {}) as { error?: string; message?: string };
    throw new ApiError(
      response.status,
      body.error ?? "http_error",
      body.message ?? `Request failed (${response.status}).`
    );
  }
  return data as T;
}

export function providerLabel(provider: string): string {
  if (provider === "github") return "GitHub";
  if (provider === "google") return "Google";
  return provider;
}

export function formatDate(iso: string | null): string {
  if (!iso) return "never";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
