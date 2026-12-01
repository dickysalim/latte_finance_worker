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
