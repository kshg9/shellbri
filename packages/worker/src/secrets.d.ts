declare global {
  interface Env {
    /** GitHub OAuth app credentials. Leave unset to hide the GitHub button. */
    GITHUB_CLIENT_ID?: string;
    GITHUB_CLIENT_SECRET?: string;
    /** Google OAuth client credentials. Leave unset to hide the Google button. */
    GOOGLE_CLIENT_ID?: string;
    GOOGLE_CLIENT_SECRET?: string;
    /** Require single-use expiring invite links for new accounts when "true". */
    INVITE_ONLY?: string;
    /** Optional hard cap on total registered users. */
    MAX_USERS?: string;
    /** GitHub username (login) of the instance owner who gets /admin/invites access. */
    ADMIN_GITHUB_LOGIN?: string;
    /** Optional numeric GitHub user ID of the instance owner (takes precedence over login). */
    ADMIN_GITHUB_ID?: string;
  }
}

export {};
