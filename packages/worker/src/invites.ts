// Expiring invite tokens and admin helpers for gating new account creation.
// `token_hash` is the SHA-256 of the raw token; `token` is retained while the
// invite is active so the admin console can copy the link, and cleared once
// exhausted.

import { randomToken, sha256Hex } from "./crypto";

export const DEFAULT_INVITE_TTL_DAYS = 7;
export const INVITE_TOKEN_PREFIX = "sbi_";

export type InviteExpiryPreset = "24h" | "7d";

export interface InviteSummary {
  id: string;
  label: string;
  token: string | null;
  maxUses: number | null;
  uses: number;
  status: "active" | "redeemed" | "expired";
  createdAt: string;
  expiresAt: string | null;
  usedAt: string | null;
}

interface InviteRow {
  token_hash: string;
  token: string | null;
  note: string | null;
  max_uses: number | null;
  uses: number;
  created_at: string;
  expires_at: string | null;
  used_at: string | null;
}

export function isInviteOnly(env: Pick<Env, "INVITE_ONLY">): boolean {
  return env.INVITE_ONLY === "true";
}

export function maxUsersLimit(env: Pick<Env, "MAX_USERS">): number | null {
  if (!env.MAX_USERS) return null;
  const parsed = Number.parseInt(env.MAX_USERS, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function isAdminIdentity(
  identity: {
    login: string;
    provider?: string | undefined;
    providerId?: string | null | undefined;
    githubId?: string | null | undefined;
  },
  env: Pick<Env, "ADMIN_GITHUB_ID" | "ADMIN_GITHUB_LOGIN">,
): boolean {
  if (identity.provider && identity.provider !== "github") return false;
  const ghId = identity.githubId ?? (identity.provider === "github" ? identity.providerId : null);
  const adminId = env.ADMIN_GITHUB_ID?.trim();
  if (adminId) {
    return ghId === adminId;
  }
  const adminLogin = env.ADMIN_GITHUB_LOGIN?.trim().toLowerCase();
  if (adminLogin) {
    return identity.login.toLowerCase() === adminLogin;
  }
  return false;
}

export async function pruneExpiredInvites(
  db: D1Database,
  nowIso = new Date().toISOString(),
): Promise<void> {
  await db
    .prepare("DELETE FROM invites WHERE uses = 0 AND expires_at IS NOT NULL AND expires_at <= ?")
    .bind(nowIso)
    .run();
}

export function computeExpiresAt(preset: InviteExpiryPreset, now = new Date()): string {
  const hours = preset === "24h" ? 24 : 7 * 24;
  return new Date(now.getTime() + hours * 60 * 60 * 1000).toISOString();
}

function toSummary(row: InviteRow, nowIso: string): InviteSummary {
  const exhausted = row.max_uses !== null && row.uses >= row.max_uses;
  const expired = !exhausted && row.expires_at !== null && row.expires_at <= nowIso;
  const status: InviteSummary["status"] = exhausted
    ? "redeemed"
    : expired
      ? "expired"
      : "active";
  return {
    id: row.token_hash,
    label: row.note?.trim() || "Friend invite",
    token: status === "active" ? row.token : null,
    maxUses: row.max_uses,
    uses: row.uses,
    status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
  };
}

export async function createInvite(
  db: D1Database,
  options: {
    note?: string | null;
    maxUses?: number | null;
    ttlDays?: number;
    expiresIn?: InviteExpiryPreset;
  } = {},
): Promise<{ token: string; tokenHash: string; expiresAt: string; invite: InviteSummary }> {
  const token = `${INVITE_TOKEN_PREFIX}${randomToken(12)}`;
  const tokenHash = await sha256Hex(token);
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = options.expiresIn
    ? computeExpiresAt(options.expiresIn, now)
    : new Date(now.getTime() + (options.ttlDays ?? DEFAULT_INVITE_TTL_DAYS) * 24 * 60 * 60 * 1000).toISOString();
  const maxUses = options.maxUses === undefined ? 1 : options.maxUses;
  const note = options.note?.trim() || null;

  await pruneExpiredInvites(db, nowIso);
  await db
    .prepare(
      `INSERT INTO invites (token_hash, token, note, max_uses, uses, created_at, expires_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    )
    .bind(tokenHash, token, note, maxUses, nowIso, expiresAt)
    .run();

  const invite = toSummary(
    {
      token_hash: tokenHash,
      token,
      note,
      max_uses: maxUses,
      uses: 0,
      created_at: nowIso,
      expires_at: expiresAt,
      used_at: null,
    },
    nowIso,
  );
  return { token, tokenHash, expiresAt, invite };
}

export async function listInvites(db: D1Database): Promise<InviteSummary[]> {
  const nowIso = new Date().toISOString();
  await pruneExpiredInvites(db, nowIso);
  const { results } = await db
    .prepare(
      `SELECT token_hash, token, note, max_uses, uses, created_at, expires_at, used_at
         FROM invites
        ORDER BY created_at DESC
        LIMIT 200`,
    )
    .all<InviteRow>();
  return results.map((row) => toSummary(row, nowIso));
}

export async function revokeInvite(db: D1Database, tokenHash: string): Promise<boolean> {
  const res = await db
    .prepare("DELETE FROM invites WHERE token_hash = ?")
    .bind(tokenHash)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export type ClaimInviteResult = { ok: true } | { ok: false; reason: string };

/**
 * Atomically claim an unexpired invite token with remaining uses for a new user.
 * Fails before claiming if the user cap is already reached.
 */
export async function claimInviteForNewUser(
  db: D1Database,
  inviteToken: string | undefined,
  newUserId: string,
  maxUsers: number | null,
): Promise<ClaimInviteResult> {
  const trimmed = inviteToken?.trim() ?? "";
  if (!trimmed) {
    return {
      ok: false,
      reason: "This service is invite-only. Open your invite link to create an account.",
    };
  }
  if (maxUsers !== null) {
    const row = await db.prepare("SELECT COUNT(*) AS count FROM users").first<{ count: number }>();
    if ((row?.count ?? 0) >= maxUsers) {
      return {
        ok: false,
        reason: "This service has reached its user limit.",
      };
    }
  }
  const tokenHash = await sha256Hex(trimmed);
  const nowIso = new Date().toISOString();
  await pruneExpiredInvites(db, nowIso);
  const claimed = await db
    .prepare(
      `UPDATE invites
          SET uses = uses + 1,
              used_at = ?,
              used_by_user_id = ?,
              token = CASE WHEN max_uses IS NOT NULL AND uses + 1 >= max_uses THEN NULL ELSE token END
        WHERE token_hash = ?
          AND (max_uses IS NULL OR uses < max_uses)
          AND (expires_at IS NULL OR expires_at > ?)
        RETURNING token_hash`,
    )
    .bind(nowIso, newUserId, tokenHash, nowIso)
    .first<{ token_hash: string }>();

  if (!claimed) {
    return {
      ok: false,
      reason: "This invite link is invalid, expired, or has already been used.",
    };
  }
  return { ok: true };
}
