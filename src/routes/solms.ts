import { Buffer } from "node:buffer";
import { Hono, type Context } from "hono";
import { limit, type AppEnv } from "../lib/http";
import { readBody } from "../lib/body";
import { conflict, forbidden, invalid, notFound, tooLarge } from "../lib/errors";
import { scope } from "../lib/ledger";
import { failOnFields } from "../lib/validate";
import { newId } from "../lib/crypto";
import { requireAuth } from "../lib/auth";
import { BALANCE_SQL } from "./account";
import { payCcBill } from "./cc-bill";
import { payLoan } from "./loan";
import { payRecurring } from "./recurring";
import { addReceipt, addTransaction, addTransfer, editTransactions } from "./transaction";

export const solms = new Hono<AppEnv>();

const MAX_MESSAGE = 2000;
/** The app shrinks a photo before sending, far below this. */
const MAX_IMAGE = 2 * 1024 * 1024;
/** How far back the chat shows, and how much of it one call returns. */
const HISTORY_MAX = 50;
const HISTORY_PAGE = 20;

// ------------------------------------------------------------------ /solms-chat
// The route the app uses. Routes the agent itself calls will live apart, under agent/.
solms.post("/solms-chat", requireAuth, async (c) => {
  const body = await readBody(c);
  const { uid, hid } = c.get("auth");
  if (!hid) throw forbidden("Please complete first login first");
  const message = typeof body.message === "string" ? body.message.trim() : "";
  const imageId = typeof body.image_id === "string" ? body.image_id : undefined;
  // A photo needs no words with it.
  if ((!message && !imageId) || message.length > MAX_MESSAGE) throw invalid({ message: `Write 1 to ${MAX_MESSAGE} characters` });
  if (imageId && !(await c.env.PHOTOS.head(`${hid}/${uid}/${imageId}`))) throw notFound("Photo not found");
  await limit(c, `solms:${uid}`, 20);

  return c.json(await c.get("deps").askSolms({ ...(await speaker(c, uid, hid)), message, imageId }));
});

/** Who is talking, as the agent needs it. The token can outlive a membership: check the person is in this household now. */
async function speaker(c: Context<AppEnv>, uid: string, hid: string) {
  const who = await c.env.DB.prepare(
    "SELECT u.name, s.timezone FROM tenant_user u JOIN app_household_setting s ON s.household_id = u.household_id WHERE u.id = ? AND u.household_id = ? AND u.is_active = 1",
  )
    .bind(uid, hid)
    .first<{ name: string; timezone: string }>();
  if (!who) throw forbidden();
  return { householdId: hid, userId: uid, userName: who.name, timezone: who.timezone };
}

/** His hello when the chat opens, in the way this person talks. */
solms.post("/solms-greet", requireAuth, async (c) => {
  const { uid, hid } = c.get("auth");
  if (!hid) throw forbidden("Please complete first login first");
  await limit(c, `solms-greet:${uid}`, 20);
  return c.json(await c.get("deps").askSolms({ ...(await speaker(c, uid, hid)), message: "", greet: true }));
});

// ------------------------------------------------------------------ /solms-confirm, /solms-cancel, /solms-swap
// What the person does with a proposal card. Only the person Solms proposed it to can.
const SAVE = { transaction: addTransaction, transfer: addTransfer, receipt: addReceipt, recurring: payRecurring, loan: payLoan, cc_bill: payCcBill, edit: editTransactions };
/** Stands in the chat while the money is saved, and stays when there is no account to report. */
const SAVED = "Tercatat.";
const DROPPED = "Baiklah, tidak jadi dicatat.";
const DROPPED_EN = "As you wish, nothing saved.";
/** Lines proposed before the app wrote the figure itself had a place for it. */
const LEFT = "{balance}";

/** "Rp. 1.250.000", cents only when there are some. Neither the sign nor the space breaks, so a figure stays in one piece. */
const rupiah = (n: number) => `${n < 0 ? "-\u2060" : ""}Rp.\u00a0${Math.abs(n).toLocaleString("id-ID", { maximumFractionDigits: 2 })}`;

/**
 * What he says once it is saved: what the account has left, in bold (`**`), then his wish if he had one. The account is
 * the one paid from, or the one money came into; on a credit card the figure is what is left of its limit.
 */
async function savedReply(c: Context<AppEnv>, payload: Record<string, unknown>, wish: unknown): Promise<string> {
  const { db, hid } = scope(c);
  const id = payload.from_account_id ?? payload.account_id;
  const account = await db
    .prepare(`SELECT a.name, a.type, a.credit_limit, ${BALANCE_SQL} AS balance FROM app_financial_account a WHERE a.household_id = ? AND a.id = ?`)
    .bind(hid, id)
    .first<{ name: string; type: string; credit_limit: number | null; balance: number }>();
  if (!account) return SAVED;
  const card = account.type === "credit_card";
  // A card's balance is negative by what is used.
  const left = card ? Math.round(((account.credit_limit ?? 0) + account.balance) * 100) / 100 : account.balance;
  const line = `${card ? "Kartu Kredit" : "Bank"} ${account.name} sisa **${rupiah(left)}**.`;
  return typeof wish === "string" && wish && !wish.includes(LEFT) ? `${line} ${wish}` : line;
}

type Proposed = { id: string; kind: keyof typeof SAVE; payload: string; card: string; status: string };

/** Their own proposal, still waiting. */
async function waiting(c: Context<AppEnv>, body: Record<string, unknown>): Promise<Proposed> {
  const { db, hid, uid } = scope(c);
  const found = await db
    .prepare("SELECT id, kind, payload, card, status FROM agent_proposal WHERE id = ? AND household_id = ? AND user_id = ?")
    .bind(typeof body.id === "string" ? body.id : "", hid, uid)
    .first<Proposed>();
  if (!found) throw notFound("Proposal not found");
  if (found.status !== "pending") throw conflict("proposal_closed", "This proposal can no longer be changed");
  return found;
}

/**
 * Decides a proposal and writes what was said into the chat he is in, so the history and his own memory have it.
 * Each statement runs only when the one before it changed something: a refused payment leaves the card waiting.
 */
function decideStmts(c: Context<AppEnv>, id: string, status: "confirmed" | "cancelled", said: unknown, reply: string) {
  const { db, hid, uid } = scope(c);
  const say = (role: "user" | "assistant", content: string) =>
    db
      .prepare(
        `INSERT INTO agent_short_term_memory (household_id, user_id, session_id, part_id, role, content)
         SELECT household_id, user_id, session_id, part_id, ?, ? FROM agent_short_term_memory
          WHERE household_id = ? AND user_id = ? AND changes() > 0 ORDER BY id DESC LIMIT 1`,
      )
      .bind(role, content, hid, uid);
  // What they typed instead of pressing the button, when they did.
  const typed = typeof said === "string" ? said.trim().slice(0, 100) : "";
  return [
    db.prepare("UPDATE agent_proposal SET status = ?, decided_at = unixepoch() WHERE id = ? AND changes() > 0").bind(status, id),
    ...(typed ? [say("user", typed)] : []),
    say("assistant", reply),
  ];
}

solms.post("/solms-confirm", requireAuth, async (c) => {
  const body = await readBody(c);
  const found = await waiting(c, body);
  c.set("viaSolms", true);
  const { done_message, ...payload } = JSON.parse(found.payload) as Record<string, unknown>;
  // Decided in the same batch as the money: a second press is refused by the database and saves nothing.
  const saved = await SAVE[found.kind](c, payload, decideStmts(c, found.id, "confirmed", body.said, SAVED));
  const made = await saved.json<{ receipt_id?: string }>();
  // What is left is only known now: the line in the chat gets it too.
  const reply = await savedReply(c, payload, done_message);
  const { db, hid, uid } = scope(c);
  await db.batch([
    db
      .prepare("UPDATE agent_short_term_memory SET content = ? WHERE id = (SELECT max(id) FROM agent_short_term_memory WHERE household_id = ? AND user_id = ? AND role = 'assistant' AND content = ?)")
      .bind(reply, hid, uid, SAVED),
    ...(made.receipt_id ? [db.prepare("UPDATE agent_proposal SET card = json_set(card, '$.receipt_id', ?) WHERE id = ?").bind(made.receipt_id, found.id)] : []),
  ]);
  return c.json({ ...made, reply }, 201);
});

solms.post("/solms-cancel", requireAuth, async (c) => {
  const body = await readBody(c);
  const found = await waiting(c, body);
  // Answered in the language they said no in.
  const reply = /^(no|never ?mind|cancel|drop)/i.test(typeof body.said === "string" ? body.said.trim() : "") ? DROPPED_EN : DROPPED;
  const [first, ...rest] = decideStmts(c, found.id, "cancelled", body.said, reply);
  const { db } = scope(c);
  // There is no money statement before it here, so one that changes a row stands in.
  await db.batch([db.prepare("UPDATE agent_proposal SET message_id = message_id WHERE id = ? AND status = 'pending'").bind(found.id), first!, ...rest]);
  return c.json({ reply });
});

/** Turns a waiting transfer around: the money goes the other way. */
solms.post("/solms-swap", requireAuth, async (c) => {
  const found = await waiting(c, await readBody(c));
  if (found.kind !== "transfer") throw conflict("not_a_transfer", "Only a transfer can be swapped");
  const payload = JSON.parse(found.payload) as Record<string, unknown>;
  const card = JSON.parse(found.card) as Record<string, unknown>;
  const flip = (o: Record<string, unknown>, a: string, b: string) => ([o[a], o[b]] = [o[b], o[a]]);
  flip(payload, "from_account_id", "to_account_id");
  flip(card, "account", "to_account");
  flip(card, "account_icon", "to_account_icon");
  await c.env.DB.prepare("UPDATE agent_proposal SET payload = ?, card = ? WHERE id = ? AND status = 'pending'").bind(JSON.stringify(payload), JSON.stringify(card), found.id).run();
  return c.json({ proposal: { ...card, id: found.id, status: "pending" } });
});

// ------------------------------------------------------------------ /solms-image
// A photo as the raw request body, so no time is spent decoding it. Its id then goes with /solms-chat.
solms.post("/solms-image", requireAuth, async (c) => {
  const { uid, hid } = scope(c);
  await limit(c, `solms-image:${uid}`, 5);
  if (Number(c.req.header("content-length") ?? 0) > MAX_IMAGE) throw tooLarge();
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (bytes.length > MAX_IMAGE) throw tooLarge();
  // JPEG by its first bytes, whatever the header says.
  if (!(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) throw invalid({ image: "Send a JPEG photo" });
  const member = await c.env.DB.prepare("SELECT 1 FROM tenant_user WHERE id = ? AND household_id = ? AND is_active = 1").bind(uid, hid).first();
  if (!member) throw forbidden();
  const id = newId();
  await c.env.PHOTOS.put(`${hid}/${uid}/${id}`, bytes, { httpMetadata: { contentType: "image/jpeg" } });
  return c.json({ image_id: id }, 201);
});

// ------------------------------------------------------------------ /solms-photo
// A photo the person sent, for their chat to show again. The key is built from the token: only their own.
solms.post("/solms-photo", requireAuth, async (c) => {
  const body = await readBody(c);
  const { hid, uid } = scope(c);
  const id = typeof body.image_id === "string" && /^[0-9a-f-]{36}$/.test(body.image_id) ? body.image_id : null;
  const found = id ? await c.env.PHOTOS.get(`${hid}/${uid}/${id}`) : null;
  if (!found) throw notFound("Photo not found");
  return c.json({ photo: `data:image/jpeg;base64,${Buffer.from(await found.arrayBuffer()).toString("base64")}` });
});

// ------------------------------------------------------------------ /solms-history
// The person's own chat: what they wrote and what Solms answered, not its tool calls or summaries.
// `before` is the id of the oldest message already shown.
solms.post("/solms-history", requireAuth, async (c) => {
  const body = await readBody(c, true);
  const { db, hid, uid } = scope(c);
  const before = body.before ?? Number.MAX_SAFE_INTEGER;
  failOnFields({ before: Number.isSafeInteger(before) ? null : "Not valid" });
  const { results } = await db
    .prepare(
      `SELECT id, role, content, image_id FROM (
         SELECT id, role, content, image_id FROM agent_short_term_memory
          WHERE household_id = ? AND user_id = ? AND (role = 'user' OR (role = 'assistant' AND tool_calls IS NULL AND content <> ''))
          ORDER BY id DESC LIMIT ?
       ) WHERE id < ? ORDER BY id DESC LIMIT ?`,
    )
    .bind(hid, uid, HISTORY_MAX, before, HISTORY_PAGE + 1)
    .all<{ id: number; role: "user" | "assistant"; content: string; image_id: string | null }>();
  const page = results.slice(0, HISTORY_PAGE).reverse();
  // The cards under those replies, with what became of them.
  const cards = await db
    .prepare("SELECT id, message_id, status, card FROM agent_proposal WHERE household_id = ? AND user_id = ? AND message_id BETWEEN ? AND ? ORDER BY rowid")
    .bind(hid, uid, page[0]?.id ?? 0, page.at(-1)?.id ?? 0)
    .all<{ id: string; message_id: number; status: string; card: string }>();
  const messages = page.map((m) => {
    const proposals = cards.results.filter((p) => p.message_id === m.id).map((p) => ({ ...JSON.parse(p.card), id: p.id, status: p.status }));
    return { id: m.id, from: m.role === "user" ? "me" : "solms", text: m.content, ...(m.image_id ? { image_id: m.image_id } : {}), ...(proposals.length > 0 ? { proposals } : {}) };
  });
  return c.json({ messages, more: results.length > HISTORY_PAGE });
});
