import { Hono } from "hono";
import type { AppEnv } from "../lib/http";
import { readBody } from "../lib/body";
import { conflict, invalid, mapDbError } from "../lib/errors";
import { requireAuth } from "../lib/auth";
import { hashPassword, verifyPassword } from "../lib/crypto";
import { assertUsernameFree, getPasswordHash, getUserById, releaseUsernameStmt, runBatch } from "../lib/accounts";
import { todayIn } from "../lib/dates";
import { clean, cleanName, failOnFields, nameError, passwordError, usernameError } from "../lib/validate";

export const profile = new Hono<AppEnv>();

const GENDERS = ["male", "female", "prefer_not_to_say"];

const isDateOfBirth = (v: unknown, today: string): boolean => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v) || v < "1900-01-01" || v > today) return false;
  const at = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(v);
};

// ------------------------------------------------------------------ /profile-update
profile.post("/profile-update", requireAuth, async (c) => {
  const body = await readBody(c);
  const db = c.env.DB;
  const { uid } = c.get("auth");
  const now = c.get("deps").now();
  const sent = (k: string) => body[k] !== undefined && body[k] !== null;
  const name = cleanName(body.name);
  const username = clean(body.username);
  const FIELDS = ["name", "username", "gender", "date_of_birth", "date_of_birth_declined"];
  if (!FIELDS.some(sent)) throw invalid({ name: "Send a name or a username" });
  const dob = body.date_of_birth;
  const declined = body.date_of_birth_declined;
  let dobError: string | null = null;
  if (sent("date_of_birth") && dob !== "") {
    const tz = await db
      .prepare("SELECT s.timezone FROM app_household_setting s JOIN tenant_user u ON u.household_id = s.household_id WHERE u.id = ?")
      .bind(uid)
      .first<{ timezone: string }>();
    if (!isDateOfBirth(dob, todayIn(tz?.timezone ?? "Asia/Jakarta", now))) dobError = "Enter a real date, YYYY-MM-DD, not in the future";
    else if (declined === true) dobError = "Send a date or prefer not to say, not both";
  }
  failOnFields({
    name: sent("name") ? nameError(name) : null,
    username: sent("username") ? usernameError(username) : null,
    gender: !sent("gender") || GENDERS.includes(body.gender as string) ? null : "Choose male, female or prefer not to say",
    date_of_birth: dobError,
    date_of_birth_declined: !sent("date_of_birth_declined") || typeof declined === "boolean" ? null : "Must be true or false",
  });

  const stmts: D1PreparedStatement[] = [];
  if (sent("username")) {
    await assertUsernameFree(db, username!, uid, now);
    stmts.push(releaseUsernameStmt(db, username!, uid, now));
    stmts.push(db.prepare("UPDATE tenant_user SET username = ?, updated_at = ? WHERE id = ?").bind(username, now, uid));
  }
  if (sent("name")) stmts.push(db.prepare("UPDATE tenant_user SET name = ?, updated_at = ? WHERE id = ?").bind(name, now, uid));
  const set = (sql: string, ...values: unknown[]) => stmts.push(db.prepare(`UPDATE tenant_user SET ${sql}, updated_at = ? WHERE id = ?`).bind(...values, now, uid));
  if (sent("gender")) set("gender = ?", body.gender);
  // Declining empties the date, and a date takes the decline back, in one statement so the DB rule always holds.
  if (declined === true) set("date_of_birth = NULL, date_of_birth_declined = 1");
  else if (sent("date_of_birth")) set("date_of_birth = ?, date_of_birth_declined = 0", dob || null);
  else if (declined === false) set("date_of_birth_declined = 0");
  await runBatch(db, stmts, mapDbError);
  return c.json({});
});

// A wrong current password is 409, never 401: the app treats 401 as "logged out".
const wrongPassword = () => conflict("wrong_password", "Current password is wrong");
const matches = async (value: unknown, hash: string) => typeof value === "string" && (await verifyPassword(value, hash));

// ------------------------------------------------------------------ /change-password
profile.post("/change-password", requireAuth, async (c) => {
  const body = await readBody(c);
  const db = c.env.DB;
  const { uid, sid } = c.get("auth");
  const now = c.get("deps").now();
  const hash = await getPasswordHash(db, uid);
  if (!hash) throw conflict("no_password", "No password is set for this account");
  if (!(await matches(body.current_password, hash))) throw wrongPassword();
  const user = (await getUserById(db, uid))!;
  failOnFields({ new_password: passwordError(body.new_password, user.username) });
  const next = await hashPassword(body.new_password as string);
  await runBatch(
    db,
    [
      db.prepare("UPDATE tenant_user_login SET password_hash = ?, updated_at = ? WHERE user_id = ? AND provider = 'password'").bind(next, now, uid),
      db.prepare("UPDATE tenant_user_session SET ended_at = ? WHERE user_id = ? AND id <> ? AND ended_at IS NULL").bind(now, uid, sid),
    ],
    mapDbError,
  );
  return c.json({});
});

// ------------------------------------------------------------------ /deactivate-account
profile.post("/deactivate-account", requireAuth, async (c) => {
  const body = await readBody(c, true);
  const db = c.env.DB;
  const { uid } = c.get("auth");
  const now = c.get("deps").now();
  const hash = await getPasswordHash(db, uid);
  if (hash && !(await matches(body.current_password, hash))) throw wrongPassword();
  await runBatch(
    db,
    [
      // Each owned household goes to its longest-standing active member who is in it now; with nobody else, the owner stays.
      db
        .prepare(
          `UPDATE tenant_household SET updated_at = ?1, owner_id = COALESCE(
             (SELECT m.user_id FROM tenant_household_member m JOIN tenant_user u ON u.id = m.user_id
              WHERE m.household_id = tenant_household.id AND u.household_id = tenant_household.id AND u.is_active = 1 AND u.id <> ?2
              ORDER BY m.created_at, m.user_id LIMIT 1), owner_id)
           WHERE owner_id = ?2`,
        )
        .bind(now, uid),
      db.prepare("UPDATE tenant_user SET is_active = 0, updated_at = ? WHERE id = ?").bind(now, uid),
      db.prepare("UPDATE tenant_user_session SET ended_at = ? WHERE user_id = ? AND ended_at IS NULL").bind(now, uid),
    ],
    mapDbError,
  );
  return c.json({});
});
