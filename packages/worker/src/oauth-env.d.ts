import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

declare global {
  interface Env {
    /** Injected by workers-oauth-provider for the defaultHandler routes. */
    OAUTH_PROVIDER: OAuthHelpers;
  }
}

export {};
