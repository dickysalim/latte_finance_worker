import { newId } from "./crypto";
import { STARTER_GROUPS } from "./starter";

export const DEFAULT_TIMEZONE = "Asia/Jakarta";

/**
 * Every account owns a household from the moment it is real (api_contracts, convention "new household").
 * Returns the new household id and the statements to add to the caller's batch, after the statement that
 * makes the user verified. Each carries the guard "the user is verified and holds no household, or already holds this one",
 * so a repeated request saves nothing twice.
 */
export function newHouseholdStmts(db: D1Database, uid: string, now: number): { hid: string; stmts: D1PreparedStatement[] } {
  const hid = newId();
  const base = "SELECT 1 FROM tenant_user WHERE id = ? AND email_verified_at IS NOT NULL";
  const before = `EXISTS (${base} AND (household_id IS NULL OR household_id = ?))`;
  const after = `EXISTS (${base} AND household_id = ?)`;
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(`INSERT INTO tenant_household (id, created_at, updated_at, owner_id) SELECT ?, ?, ?, NULL WHERE ${before}`)
      .bind(hid, now, now, uid, hid),
    db
      .prepare(`INSERT INTO tenant_household_member (household_id, user_id, created_at) SELECT ?, ?, ? WHERE ${before}`)
      .bind(hid, uid, now, uid, hid),
    db
      .prepare("UPDATE tenant_user SET household_id = ?, home_household_id = ?, updated_at = ? WHERE id = ? AND household_id IS NULL")
      .bind(hid, hid, now, uid),
    db.prepare(`UPDATE tenant_household SET owner_id = ? WHERE id = ? AND owner_id IS NULL AND ${after}`).bind(uid, hid, uid, hid),
    db
      .prepare(
        `INSERT INTO app_household_setting (household_id, cycle_start_day, savings_target_amount, updated_at, updated_by, savings_target_metrics, timezone)
         SELECT ?, 1, 0, ?, ?, 'net_balance', ? WHERE ${after}`,
      )
      .bind(hid, now, uid, DEFAULT_TIMEZONE, uid, hid),
  ];
  for (const g of STARTER_GROUPS) {
    const gid = newId();
    stmts.push(
      db
        .prepare(
          `INSERT INTO app_transaction_group (id, created_at, created_by, household_id, is_active, updated_at, updated_by, name, type, icon, color)
           SELECT ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ? WHERE ${after}`,
        )
        .bind(gid, now, uid, hid, now, uid, g.name, g.type, g.icon, g.color, uid, hid),
    );
    for (const [cat, icon] of g.categories) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO app_transaction_category (id, created_at, created_by, household_id, is_active, updated_at, updated_by, group_id, name, icon)
             SELECT ?, ?, ?, ?, 1, ?, ?, ?, ?, ? WHERE ${after}`,
          )
          .bind(newId(), now, uid, hid, now, uid, gid, cat, icon, uid, hid),
      );
    }
  }
  return { hid, stmts };
}
