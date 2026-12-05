declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    /** Photos sent to Solms. */
    PHOTOS: R2Bucket;
    /** The Solms agent worker (latte_finance_agent). */
    AGENT?: Fetcher;
    APP_URL: string;
    /** Local dev only: one extra web origin, to open the app from a phone on the same network. Never set in production. */
    DEV_ORIGIN?: string;
    /** Comma separated Google OAuth client ids (public). Empty until the Google client exists. */
    GOOGLE_CLIENT_IDS: string;
    /** "resend" sends through Resend (production). "log" sends nothing and logs the links (local, .dev.vars). */
    EMAIL_MODE?: "resend" | "log";
    /** Sender shown on emails, for example "Latte Finance <noreply@example.com>". */
    MAIL_FROM: string;
    /** Wrangler secrets. Never in wrangler.toml or git. */
    JWT_SECRET: string;
    RESEND_API_KEY?: string;
    /** Cloudflare rate limiting bindings (5 and 20 calls per 60 seconds). */
    RL_1?: { limit(options: { key: string }): Promise<{ success: boolean }> };
    RL_5?: { limit(options: { key: string }): Promise<{ success: boolean }> };
    RL_20?: { limit(options: { key: string }): Promise<{ success: boolean }> };
    TEST_MIGRATIONS: import("@cloudflare/vitest-plugin").D1Migration[];
  }
}
