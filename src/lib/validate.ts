import { invalid } from "./errors";

/** Lowercase and trim, or null when the value is not a string. */
export const clean = (v: unknown): string | null => (typeof v === "string" ? v.trim().toLowerCase() : null);

/** Like `clean`, and runs of whitespace become one space: the name rule allows single spaces only. */
export const cleanName = (v: unknown): string | null => {
  const c = clean(v);
  return c === null ? null : c.replace(/\s+/g, " ");
};

// The field rules live in api_contracts, convention: validation. The app checks the same ones
// (latte_finance_mobile/src/lib/validation.ts); keep the two files in step.
export const MSG = {
  email: "Enter a valid email",
  username: "3 to 20 characters: a to z, 0 to 9, . and _ only, starting and ending with a letter or number",
  name: "2 to 50 letters, with single spaces between words",
  password: "8 to 64 characters with a lowercase letter, an uppercase letter and a number",
  passwordCommon: "Too common, please pick another password",
  passwordHasUsername: "Password must not contain your username",
};

const EMAIL_LOCAL = /^[a-z0-9_%+-]+(\.[a-z0-9_%+-]+)*$/;
const EMAIL_LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

export function emailError(v: string | null): string | null {
  if (v === null || v.length > 254) return MSG.email;
  const at = v.indexOf("@");
  if (at < 1 || at !== v.lastIndexOf("@")) return MSG.email;
  const local = v.slice(0, at);
  const labels = v.slice(at + 1).split(".");
  if (local.length > 64 || !EMAIL_LOCAL.test(local)) return MSG.email;
  if (labels.length < 2 || !labels.every((l) => l.length <= 63 && EMAIL_LABEL.test(l))) return MSG.email;
  return /^[a-z]{2,24}$/.test(labels[labels.length - 1]!) ? null : MSG.email;
}

export function usernameError(v: string | null): string | null {
  const ok = v !== null && v.length >= 3 && v.length <= 20 && /^[a-z0-9]+([._][a-z0-9]+)*$/.test(v);
  return ok ? null : MSG.username;
}

export function nameError(v: string | null): string | null {
  const ok = v !== null && v.length >= 2 && v.length <= 50 && /^\p{L}+( \p{L}+)*$/u.test(v);
  return ok ? null : MSG.name;
}

/** The most used passwords, compared in lowercase. Kept short on purpose: the shape rules do the rest. */
const COMMON = new Set([
  "password", "password1", "password12", "password123", "password1234", "passw0rd", "p@ssw0rd", "p@ssword1",
  "12345678", "123456789", "1234567890", "123123123", "11111111", "00000000", "87654321",
  "qwerty123", "qwertyuiop", "qwerty12345", "1q2w3e4r", "1q2w3e4r5t", "q1w2e3r4", "zaq12wsx",
  "iloveyou", "iloveyou1", "welcome1", "welcome123", "letmein123", "admin123", "administrator",
  "abc12345", "abcd1234", "abcdefgh1", "monkey123", "dragon123", "football1", "baseball1",
  "sunshine1", "princess1", "superman1", "trustno1", "changeme", "changeme123", "latte123", "lattefinance",
]);

/** `username` is the cleaned username sent with the password, when the request carries one. */
export function passwordError(v: unknown, username?: string | null): string | null {
  if (typeof v !== "string" || v.length < 8 || v.length > 64) return MSG.password;
  if (!/[a-z]/.test(v) || !/[A-Z]/.test(v) || !/[0-9]/.test(v)) return MSG.password;
  const lower = v.toLowerCase();
  if (COMMON.has(lower)) return MSG.passwordCommon;
  if (username && username.length >= 3 && lower.includes(username)) return MSG.passwordHasUsername;
  return null;
}

/** A required non-empty string such as a token or an id. */
export const requiredString = (v: unknown, message: string): string | null =>
  typeof v === "string" && v.trim() !== "" ? null : message;

/** Throw 422 with every field that has a message. */
export function failOnFields(checks: Record<string, string | null>): void {
  const fields = Object.fromEntries(Object.entries(checks).filter(([, m]) => m !== null)) as Record<string, string>;
  if (Object.keys(fields).length > 0) throw invalid(fields);
}

/** The largest amount accepted: above this a REAL stops being exact to the cent. */
const MAX_MONEY = 999_999_999_999.99;

/** A money value: a number from `min` up, with at most 2 decimals. */
export const isMoney = (v: unknown, min: number): v is number =>
  typeof v === "number" && v >= min && v <= MAX_MONEY && Math.round(v * 100) / 100 === v;

/** Money rounded back to whole cents after arithmetic. */
export const roundMoney = (n: number) => Math.round(n * 100) / 100;

/** An amount that must be above zero. */
export const amountError = (v: unknown): string | null => (isMoney(v, 0.01) ? null : "Amount must be more than 0, with at most 2 decimals");

/** The name of something recorded or planned; the caller trims it. */
export const entryNameError = (name: string): string | null => (name.length >= 1 && name.length <= 100 ? null : "Name must be 1 to 100 characters");

export const flagError = (v: unknown): string | null => (typeof v === "boolean" ? null : "Must be true or false");
