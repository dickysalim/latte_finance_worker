import type { Hono } from "hono";
import type { AppEnv } from "../lib/http";
import { requireAuth } from "../lib/auth";
import { cycleOf, todayIn } from "../lib/dates";

// ------------------------------------------------------------------ /home
// Everything Home shows, in one call: the app opens with one round trip instead of a dozen, most of them one after
// another. Each part is the reply of its own route, run here side by side under the caller's token, so it is exactly
// what that route answers. A part that fails is left out, and the app reads it on its own.

/** Since the start: any cycle can be picked on Home, so the changes reach all the way back. */
const EVERY_CHANGE = "2000-01-01";
/** /transaction-list gives at most this many at a time. */
const PAGE = 100;

export function mountHome(app: Hono<AppEnv>) {
  app.post("/home", requireAuth, async (c) => {
    const auth = c.req.header("Authorization")!;
    let ctx: typeof c.executionCtx | undefined;
    try {
      ctx = c.executionCtx;
    } catch {
      // Tests run without one.
    }
    /** One of the app's own routes, answered here. Null when it refused. */
    const part = async <T>(path: string, body: Record<string, unknown> = {}): Promise<T | null> => {
      const res = await app.request(path, { method: "POST", headers: { Authorization: auth, "Content-Type": "application/json" }, body: JSON.stringify(body) }, c.env, ctx);
      return res.ok ? ((await res.json()) as T) : null;
    };
    const pick = <T, K extends keyof T>(key: K) => (r: T | null) => (r ? r[key] : undefined);

    const setting = part<{ cycle_start_day: number; timezone: string }>("/setting-get");
    const [found, accounts, changes, bills, recurring, loans, budgets, invites] = await Promise.all([
      setting,
      part<{ accounts: unknown[] }>("/account-list").then(pick("accounts")),
      part<{ changes: unknown[] }>("/account-changes", { from: EVERY_CHANGE }).then(pick("changes")),
      part<{ bills: unknown[] }>("/cc-bill-list").then(pick("bills")),
      part<{ recurring: unknown[] }>("/recurring-list").then(pick("recurring")),
      part<{ loans: unknown[] }>("/loan-list").then(pick("loans")),
      part<{ budgets: unknown[] }>("/budget-list").then(pick("budgets")),
      part<{ invites: unknown[] }>("/invites").then(pick("invites")),
    ]);

    // The current cycle's transactions need the setting first.
    let today: string | undefined;
    let span: { from: string; to: string } | undefined;
    let transactions: unknown[] | undefined;
    if (found) {
      today = todayIn(found.timezone, c.get("deps").now());
      const cycle = cycleOf(today, found.cycle_start_day);
      span = { from: cycle.start, to: cycle.end };
      const all: unknown[] = [];
      for (;;) {
        const page = await part<{ transactions: unknown[]; total: number }>("/transaction-list", { ...span, limit: PAGE, offset: all.length });
        if (!page) break;
        all.push(...page.transactions);
        if (all.length >= page.total || page.transactions.length === 0) {
          transactions = all;
          break;
        }
      }
    }

    return c.json({ setting: found ?? undefined, today, span, accounts, changes, bills, recurring, loans, budgets, invites, transactions });
  });
}
