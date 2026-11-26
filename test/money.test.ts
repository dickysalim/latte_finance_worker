import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { isMoney } from "../src/lib/validate";

describe("money values", () => {
  it("accepts up to 2 decimals and nothing finer", () => {
    for (const ok of [0, 1, 0.1, 0.07, 1.005e3, 12500.5, 999999999999.99]) expect(isMoney(ok, 0), String(ok)).toBe(true);
    for (const bad of [-1, 0.001, 1.005, 12.345, Number.NaN, Number.POSITIVE_INFINITY, 1e13, "10"]) expect(isMoney(bad, 0), String(bad)).toBe(false);
  });

  it("is stored as REAL, with the same rule in the database", async () => {
    const column = await env.DB.prepare("SELECT type FROM pragma_table_info('app_transaction') WHERE name = 'amount'").first<{ type: string }>();
    expect(column?.type).toBe("REAL");
    const table = await env.DB.prepare("SELECT sql FROM sqlite_master WHERE name = 'app_transaction'").first<{ sql: string }>();
    expect(table?.sql).toContain("amount = round(amount, 2)");
  });
});
