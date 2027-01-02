import { env } from "cloudflare:workers";
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { beforeEach } from "vitest";

// The migrations are read at config time (vitest.config.ts) and passed in as a
// binding because the Workers runtime has no filesystem access.
beforeEach(async () => {
  const migrations = (env as Env & { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS;
  await applyD1Migrations(env.DB, migrations);
  // Miniflare keeps local D1 state between tests in a file, so start each test
  // with empty application tables.
  await env.DB.prepare("DELETE FROM pairing_codes").run();
  await env.DB.prepare("DELETE FROM portals").run();
  await env.DB.prepare("DELETE FROM devices").run();
  await env.DB.prepare("DELETE FROM console_sessions").run();
  await env.DB.prepare("DELETE FROM invites").run();
  await env.DB.prepare("DELETE FROM users").run();
});
