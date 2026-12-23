import { claimInviteForNewUser } from "./invites";
import type { Provider, ProviderProfile } from "./providers";

/** What an MCP token carries in its encrypted props and what the console session shows. */
export interface User {
  id: string;
  githubId?: string | null | undefined;
  login: string;
  email: string | null;
  provider: Provider;
}

export interface UserRecord {
  id: string;
  login: string;
  email: string | null;
  provider: Provider;
  createdAt: string;
}

export async function listUsers(db: D1Database): Promise<UserRecord[]> {
  const { results } = await db
    .prepare(
      "SELECT id, github_id, login, email, created_at FROM users ORDER BY created_at DESC LIMIT 200",
    )
    .all<{
      id: string;
      github_id: string | null;
      login: string;
      email: string | null;
      created_at: string;
    }>();
  return results.map((row) => ({
    id: row.id,
    login: row.login,
    email: row.email,
    provider: row.github_id ? "github" : "google",
    createdAt: row.created_at,
  }));
}

export async function deleteUser(db: D1Database, userId: string): Promise<boolean> {
  const res = await db.prepare("DELETE FROM users WHERE id = ?").bind(userId).run();
  return (res.meta.changes ?? 0) > 0;
}

export async function userExists(db: D1Database, userId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS ok FROM users WHERE id = ?")
    .bind(userId)
    .first<{ ok: number }>();
  return row !== null;
}

export async function upsertUser(db: D1Database, profile: ProviderProfile): Promise<User> {
  const now = new Date().toISOString();
  // `profile.provider` is a union of two literals, so this column name is safe.
  const idColumn = profile.provider === "github" ? "github_id" : "google_id";

  const existing = await db
    .prepare(`SELECT id FROM users WHERE ${idColumn} = ?`)
    .bind(profile.providerId)
    .first<{ id: string }>();

  if (existing) {
    await db
      .prepare("UPDATE users SET login = ?, email = ?, updated_at = ? WHERE id = ?")
      .bind(profile.login, profile.email, now, existing.id)
      .run();
    return {
      id: existing.id,
      githubId: profile.provider === "github" ? profile.providerId : null,
      login: profile.login,
      email: profile.email,
      provider: profile.provider,
    };
  }

  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO users (id, github_id, google_id, login, email, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      profile.provider === "github" ? profile.providerId : null,
      profile.provider === "google" ? profile.providerId : null,
      profile.login,
      profile.email,
      now,
      now
    )
    .run();

  return {
    id,
    githubId: profile.provider === "github" ? profile.providerId : null,
    login: profile.login,
    email: profile.email,
    provider: profile.provider,
  };
}

export type SignInResult =
  | { ok: true; user: User }
  | { ok: false; error: string };

/**
 * Sign in an existing user, or register a new user. When `inviteOnly` is true,
 * brand-new accounts must present a valid, unused, unexpired invite token,
 * which is atomically consumed before the user row is created.
 */
export async function signInOrRegisterUser(
  db: D1Database,
  profile: ProviderProfile,
  options: {
    inviteOnly: boolean;
    inviteToken?: string | undefined;
    maxUsers: number | null;
    isAdmin?: boolean | undefined;
  }
): Promise<SignInResult> {
  const now = new Date().toISOString();
  const idColumn = profile.provider === "github" ? "github_id" : "google_id";

  const existing = await db
    .prepare(`SELECT id FROM users WHERE ${idColumn} = ?`)
    .bind(profile.providerId)
    .first<{ id: string }>();

  if (existing) {
    await db
      .prepare("UPDATE users SET login = ?, email = ?, updated_at = ? WHERE id = ?")
      .bind(profile.login, profile.email, now, existing.id)
      .run();
    return {
      ok: true,
      user: {
        id: existing.id,
        githubId: profile.provider === "github" ? profile.providerId : null,
        login: profile.login,
        email: profile.email,
        provider: profile.provider,
      },
    };
  }

  const id = crypto.randomUUID();
  if (options.inviteOnly && !options.isAdmin) {
    const claimed = await claimInviteForNewUser(db, options.inviteToken, id, options.maxUsers);
    if (!claimed.ok) return { ok: false, error: claimed.reason };
  }

  await db
    .prepare(
      `INSERT INTO users (id, github_id, google_id, login, email, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      profile.provider === "github" ? profile.providerId : null,
      profile.provider === "google" ? profile.providerId : null,
      profile.login,
      profile.email,
      now,
      now
    )
    .run();

  return {
    ok: true,
    user: {
      id,
      githubId: profile.provider === "github" ? profile.providerId : null,
      login: profile.login,
      email: profile.email,
      provider: profile.provider,
    },
  };
}
