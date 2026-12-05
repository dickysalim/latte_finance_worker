import { describe, expect, it } from "vitest";
import { rejects, run, seedHousehold, uid } from "./helpers";

const stm = (c: { hh: string; owner: string }, over: Record<string, unknown> = {}) => {
  const v = { session_id: uid(), part_id: uid(), role: "user", content: "hi", tool_calls: null, tool_call_id: null, ...over };
  return run(
    "INSERT INTO agent_short_term_memory (household_id, user_id, session_id, part_id, role, content, tool_calls, tool_call_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    c.hh, c.owner, v.session_id, v.part_id, v.role, v.content, v.tool_calls, v.tool_call_id,
  );
};

const ltm = (c: { hh: string; owner: string }, fact = "Food is paid with cash", category = "rule") =>
  run("INSERT INTO agent_long_term_memory (household_id, taught_by, fact, category) VALUES (?, ?, ?, ?)", c.hh, c.owner, fact, category);

describe("agent_short_term_memory", () => {
  it("accepts a turn with a tool call", async () => {
    const c = await seedHousehold();
    await stm(c);
    await stm(c, { role: "assistant", tool_calls: "[]" });
    await stm(c, { role: "tool", tool_call_id: "call-1" });
  });

  it("checks role, tool fields and ids", async () => {
    const c = await seedHousehold();
    await rejects(stm(c, { role: "system" }), "CHECK");
    await rejects(stm(c, { tool_calls: "[]" }), "CHECK");
    await rejects(stm(c, { role: "assistant", tool_calls: "not json" }), "CHECK");
    await rejects(stm(c, { role: "tool" }), "CHECK");
    await rejects(stm(c, { tool_call_id: "call-1" }), "CHECK");
    await rejects(stm(c, { part_id: "short" }), "CHECK");
  });

  it("keeps a photo id on the person's own messages only", async () => {
    const c = await seedHousehold();
    const add = (role: string, image: string) =>
      run("INSERT INTO agent_short_term_memory (household_id, user_id, session_id, part_id, role, content, image_id) VALUES (?, ?, ?, ?, ?, '[photo]', ?)", c.hh, c.owner, uid(), uid(), role, image);
    await add("user", uid());
    await rejects(add("assistant", uid()), "CHECK");
    await rejects(add("user", "short"), "CHECK");
  });

  it("only for a member of the household", async () => {
    const a = await seedHousehold();
    const b = await seedHousehold();
    await rejects(stm({ hh: a.hh, owner: b.owner }), "FOREIGN KEY");
  });
});

describe("agent_long_term_memory", () => {
  it("checks the fact, the category and the member", async () => {
    const a = await seedHousehold();
    const b = await seedHousehold();
    await ltm(a);
    await rejects(ltm(a, ""), "CHECK");
    await rejects(ltm(a, " padded "), "CHECK");
    await rejects(ltm(a, "x".repeat(501)), "CHECK");
    await rejects(ltm(a, "fact", "other"), "CHECK");
    await rejects(ltm({ hh: a.hh, owner: b.owner }), "FOREIGN KEY");
  });

  it("keeps its household and stays forgotten", async () => {
    const a = await seedHousehold();
    const b = await seedHousehold();
    const id = (await ltm(a)).meta.last_row_id;
    await rejects(run("UPDATE agent_long_term_memory SET household_id = ? WHERE id = ?", b.hh, id), "household_id never changes");
    await run("UPDATE agent_long_term_memory SET is_active = 0 WHERE id = ?", id);
    await rejects(run("UPDATE agent_long_term_memory SET is_active = 1 WHERE id = ?", id), "never goes back");
  });
});

describe("agent_long_term_memory dates and privacy", () => {
  const set = (column: string, value: unknown, id: number) => run(`UPDATE agent_long_term_memory SET ${column} = ? WHERE id = ?`, value, id);

  it("takes a yearly day, an end day and a private flag", async () => {
    const a = await seedHousehold();
    const id = (await ltm(a)).meta.last_row_id;
    await set("on_date", "02-29", id);
    await set("expires_on", "2027-03-31", id);
    await set("is_private", 1, id);
    await rejects(set("on_date", "13-01", id), "CHECK");
    await rejects(set("on_date", "2-1", id), "CHECK");
    await rejects(set("on_date", "02-30", id), "CHECK");
    await rejects(set("expires_on", "2027-02-30", id), "CHECK");
    await rejects(set("is_private", 2, id), "CHECK");
  });
});

describe("agent_household_habit", () => {
  const habit = (hh: string, habits: string) => run("INSERT INTO agent_household_habit (household_id, habits) VALUES (?, ?)", hh, habits);

  it("one short text per household", async () => {
    const a = await seedHousehold();
    await habit(a.hh, "You say nengtutu for thanks.");
    await rejects(habit(a.hh, "again"), "UNIQUE");
    const b = await seedHousehold();
    await rejects(habit(b.hh, " padded "), "CHECK");
    await rejects(habit(b.hh, "x".repeat(1001)), "CHECK");
    await rejects(habit(uid(), "no household"), "FOREIGN KEY");
  });
});

describe("agent_reminder", () => {
  const remind = (c: { hh: string; owner: string }, over: Record<string, unknown> = {}) => {
    const v = { for_user: null, remind_on: "2027-01-12", note: "Record the gift", closed_by: null, closed_at: null, ...over };
    return run(
      "INSERT INTO agent_reminder (household_id, created_by, for_user, remind_on, note, closed_by, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      c.hh, c.owner, v.for_user, v.remind_on, v.note, v.closed_by, v.closed_at,
    );
  };

  it("checks the day, the note, closing and the members", async () => {
    const a = await seedHousehold();
    const b = await seedHousehold();
    await remind(a);
    await remind(a, { for_user: a.owner, closed_by: a.owner, closed_at: 1 });
    await rejects(remind(a, { remind_on: "2027-02-30" }), "CHECK");
    await rejects(remind(a, { note: "" }), "CHECK");
    await rejects(remind(a, { note: " padded " }), "CHECK");
    await rejects(remind(a, { note: "x".repeat(301) }), "CHECK");
    await rejects(remind(a, { closed_by: a.owner }), "CHECK");
    await rejects(remind(a, { for_user: b.owner }), "FOREIGN KEY");
    await rejects(remind({ hh: a.hh, owner: b.owner }), "FOREIGN KEY");
  });

  it("keeps its household and stays closed", async () => {
    const a = await seedHousehold();
    const b = await seedHousehold();
    const id = (await remind(a)).meta.last_row_id;
    await rejects(run("UPDATE agent_reminder SET household_id = ? WHERE id = ?", b.hh, id), "household_id never changes");
    await run("UPDATE agent_reminder SET closed_by = ?, closed_at = 1 WHERE id = ?", a.owner, id);
    await rejects(run("UPDATE agent_reminder SET closed_by = NULL, closed_at = NULL WHERE id = ?", id), "stays closed");
  });
});
