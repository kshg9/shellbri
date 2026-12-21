import type { Provider, ProviderProfile } from "./providers";

/** What an MCP token carries in its encrypted props and what the console session shows. */
export interface User {
  id: string;
  login: string;
  email: string | null;
  provider: Provider;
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
    login: profile.login,
    email: profile.email,
    provider: profile.provider,
  };
}
