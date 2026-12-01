import path from "node:path";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.toml" },
        miniflare: {
          bindings: { TEST_MIGRATIONS: migrations, JWT_SECRET: "test-secret-not-real" },
          // The agent is another repository: stand in for it.
          serviceBindings: { AGENT: () => Response.json({ reply: "stand-in" }) as any },
        },
      }),
    ],
    test: { setupFiles: ["./test/apply-migrations.ts"], testTimeout: 20000 },
  };
});
