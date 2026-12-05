import type { Ctx } from "./http";
import { forbidden, notFound } from "./errors";
import { failOnFields } from "./validate";
import { cycleOf, isRealDate, todayIn } from "./dates";
import { newId } from "./crypto";

/** What every household route needs, or 403 before first login is done. */
export function scope(c: Ctx) {
  const { uid, hid } = c.get("auth");
  if (!hid) throw forbidden("Please complete first login first");
  return { uid, hid, db: c.env.DB, now: c.get("deps").now() };
}
export type Scope = ReturnType<typeof scope>;

/** A value counts as sent when it is there and not null. */
export const sent = (v: unknown) => v !== undefined && v !== null;
export const trimmed = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** The household's today and the day its cycle starts. */
export async function calendarOf({ db, hid, now }: Scope) {
  const s = await db
    .prepare("SELECT timezone, cycle_start_day FROM app_household_setting WHERE household_id = ?")
    .bind(hid)
    .first<{ timezone: string; cycle_start_day: number }>();
  const timezone = s?.timezone ?? "Asia/Jakarta";
  return { today: todayIn(timezone, now), startDay: s?.cycle_start_day ?? 1, timezone };
}

export async function requireAccount({ db, hid }: Scope, id: unknown) {
  const found = await db
    .prepare("SELECT type FROM app_financial_account WHERE household_id = ? AND id = ? AND is_active = 1")
    .bind(hid, typeof id === "string" ? id : "")
    .first<{ type: string }>();
  if (!found) throw notFound("Account not found");
  return found;
}

/** The group type of an active category, or null when there is no such category. */
export const categoryType = async ({ db, hid }: Scope, id: unknown) =>
  (
    await db
      .prepare(
        `SELECT g.type FROM app_transaction_category c JOIN app_transaction_group g ON g.household_id = c.household_id AND g.id = c.group_id
         WHERE c.household_id = ? AND c.id = ? AND c.is_active = 1`,
      )
      .bind(hid, typeof id === "string" ? id : "")
      .first<{ type: "expense" | "income" }>()
  )?.type ?? null;

export const nameUsed = ({ db, hid }: Scope, table: "app_loan" | "app_recurring_transaction", name: string, except: string) =>
  db
    .prepare(`SELECT 1 FROM ${table} WHERE household_id = ? AND is_active = 1 AND name = ? COLLATE NOCASE AND id <> ?`)
    .bind(hid, name, except)
    .first();

/** Insert one row of a household table with the usual columns filled in. */
export function insertStmt({ db, hid, uid, now }: Scope, table: string, values: Record<string, unknown>, id = newId()) {
  const row = { id, created_at: now, created_by: uid, household_id: hid, is_active: 1, updated_at: now, updated_by: uid, ...values };
  const cols = Object.keys(row);
  return db.prepare(`INSERT INTO ${table} (${cols.map((k) => `"${k}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).bind(...Object.values(row));
}

export function updateStmt({ db, hid, uid, now }: Scope, table: string, id: unknown, values: Record<string, unknown>) {
  const row = { ...values, updated_at: now, updated_by: uid };
  return db
    .prepare(`UPDATE ${table} SET ${Object.keys(row).map((k) => `"${k}" = ?`).join(", ")} WHERE household_id = ? AND id = ?`)
    .bind(...Object.values(row), hid, id);
}

/**
 * A transaction row that is only written while `guard` still holds, so two requests at once cannot both pay.
 * The caller reads `meta.changes` to see whether it went in.
 */
export function guardedTransactionStmt({ db, hid, uid, now }: Scope, id: string, values: Record<string, unknown>, guard: string, guardBinds: unknown[]) {
  const row = { id, created_at: now, created_by: uid, household_id: hid, is_active: 1, updated_at: now, updated_by: uid, ...values };
  const cols = Object.keys(row);
  return db
    .prepare(`INSERT INTO app_transaction (${cols.map((k) => `"${k}"`).join(", ")}) SELECT ${cols.map(() => "?").join(", ")} WHERE ${guard}`)
    .bind(...Object.values(row), ...guardBinds);
}

/** The row of an active record in the household, or 404 with `message`. */
export async function requireRow<T>({ db, hid }: Scope, table: string, id: unknown, message: string): Promise<T> {
  const found = await db
    .prepare(`SELECT * FROM ${table} WHERE household_id = ? AND id = ? AND is_active = 1`)
    .bind(hid, typeof id === "string" ? id : "")
    .first<T>();
  if (!found) throw notFound(message);
  return found;
}

/** The cycle a list is asked about: the one holding `date`, or today's. `asOf` is the day things count as started by. */
export function askedCycle(date: unknown, today: string, startDay: number) {
  const asked = sent(date) ? date : null;
  failOnFields({ date: asked === null || isRealDate(asked) ? null : "Date must be YYYY-MM-DD" });
  const cycle = cycleOf(isRealDate(asked) ? asked : today, startDay);
  return { cycle, asOf: asked === null ? today : cycle.end };
}
