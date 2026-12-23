import { clearCookie, readCookie, serializeCookie } from "./cookies";
import { randomToken, sha256Hex } from "./crypto";
import type { User } from "./users";

const SESSION_COOKIE = "shellbri_session";
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

interface SessionUserRow {
  id: string;
  github_id: string | null;
  google_id: string | null;
  login: string;
  email: string | null;
}

/** Creates a browser session row and returns the raw token (only the hash is stored). */
export async function createSession(db: D1Database, userId: string): Promise<string> {
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000);

  await db
    .prepare(
      `INSERT INTO console_sessions (token_hash, user_id, expires_at, created_at)
       VALUES (?, ?, ?, ?)`
    )
    .bind(tokenHash, userId, expiresAt.toISOString(), now.toISOString())
    .run();

  return token;
}

export function sessionCookie(request: Request, token: string): string {
  return serializeCookie(SESSION_COOKIE, token, request, {
    maxAgeSeconds: SESSION_TTL_SECONDS,
  });
}

export function clearSessionCookie(request: Request): string {
  return clearCookie(SESSION_COOKIE, request);
}

/** Deletes the current browser session, if any. */
export async function deleteSession(request: Request, env: Env): Promise<void> {
  const token = readCookie(request.headers.get("Cookie"), SESSION_COOKIE);
  if (!token) return;

  const tokenHash = await sha256Hex(token);
  await env.DB.prepare("DELETE FROM console_sessions WHERE token_hash = ?")
    .bind(tokenHash)
    .run();
}

export async function getSessionUser(request: Request, env: Env): Promise<User | null> {
  const token = readCookie(request.headers.get("Cookie"), SESSION_COOKIE);
  if (!token) return null;

  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT u.id, u.github_id, u.google_id, u.login, u.email
       FROM console_sessions s
       JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ?`
  )
    .bind(tokenHash, new Date().toISOString())
    .first<SessionUserRow>();

  if (!row) return null;

  return {
    id: row.id,
    githubId: row.github_id,
    login: row.login,
    email: row.email,
    provider: row.github_id ? "github" : "google",
  };
}
