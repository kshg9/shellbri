declare global {
  interface Env {
    /** GitHub OAuth app credentials. Leave unset to hide the GitHub button. */
    GITHUB_CLIENT_ID?: string;
    GITHUB_CLIENT_SECRET?: string;
    /** Google OAuth client credentials. Leave unset to hide the Google button. */
    GOOGLE_CLIENT_ID?: string;
    GOOGLE_CLIENT_SECRET?: string;
  }
}

export {};
