import { Hono } from "hono";
import type { AppEnv } from "../lib/http";
import { readBody } from "../lib/body";
import { forbidden, invalid, mapDbError } from "../lib/errors";
import { requireAuth } from "../lib/auth";
import { runBatch } from "../lib/accounts";
import { failOnFields } from "../lib/validate";

export const setting = new Hono<AppEnv>();

const FIELDS = ["cycle_start_day", "savings_target_amount", "savings_target_metrics", "timezone"] as const;

const isTimezone = (v: unknown): v is string => {
  if (typeof v !== "string" || v === "") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: v });
    return true;
  } catch {
    return false;
  }
};

const RULES: Record<(typeof FIELDS)[number], { ok: (v: unknown) => boolean; message: string }> = {
  cycle_start_day: { ok: (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 31, message: "Cycle start day must be 1 to 31" },
  savings_target_amount: { ok: (v) => Number.isSafeInteger(v) && (v as number) >= 0, message: "Target must be a whole number, 0 or more" },
  savings_target_metrics: { ok: (v) => v === "net_balance" || v === "net_worth", message: "Choose net_balance or net_worth" },
  timezone: { ok: isTimezone, message: "Unknown time zone" },
};

// ------------------------------------------------------------------ /setting-get
setting.post("/setting-get", requireAuth, async (c) => {
  await readBody(c, true);
  const hid = c.get("auth").hid;
  if (!hid) throw forbidden("Please complete first login first");
  const found = await c.env.DB.prepare(`SELECT ${FIELDS.join(", ")} FROM app_household_setting WHERE household_id = ?`).bind(hid).first();
  return c.json(found);
});

// ------------------------------------------------------------------ /setting-update
setting.post("/setting-update", requireAuth, async (c) => {
  const body = await readBody(c);
  const { uid, hid } = c.get("auth");
  if (!hid) throw forbidden("Please complete first login first");
  const sent = FIELDS.filter((f) => body[f] !== undefined && body[f] !== null);
  if (sent.length === 0) throw invalid({ cycle_start_day: "Send at least one setting" });
  failOnFields(Object.fromEntries(sent.map((f) => [f, RULES[f].ok(body[f]) ? null : RULES[f].message])));

  const db = c.env.DB;
  await runBatch(
    db,
    [
      db
        .prepare(`UPDATE app_household_setting SET ${sent.map((f) => `${f} = ?`).join(", ")}, updated_by = ?, updated_at = ? WHERE household_id = ?`)
        .bind(...sent.map((f) => body[f]), uid, c.get("deps").now(), hid),
    ],
    mapDbError,
  );
  return c.json({});
});
