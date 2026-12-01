import { Hono } from "hono";
import { cors } from "hono/cors";
import { depsFor, type Deps } from "./lib/deps";
import type { AppEnv } from "./lib/http";
import { signup } from "./routes/signup";
import { session } from "./routes/session";
import { household } from "./routes/household";
import { account } from "./routes/account";
import { category } from "./routes/category";
import { profile } from "./routes/profile";
import { setting } from "./routes/setting";
import { transaction } from "./routes/transaction";
import { recurring } from "./routes/recurring";
import { loan } from "./routes/loan";
import { ccBill } from "./routes/cc-bill";
import { budget } from "./routes/budget";
import { lendBorrow } from "./routes/lend-borrow";
import { solms } from "./routes/solms";
import { ApiError, notFound } from "./lib/errors";

const ALLOWED_ORIGINS = [
  "https://mobile.lattefinance.app",
  "https://latte-finance-mobile.latte-factor.workers.dev",
  "http://localhost:8081", // Expo web, default port
  "http://localhost:4001", // Expo web, reserved port
  "http://localhost:5173",
];

export function createApp(deps?: Deps) {
  const app = new Hono<AppEnv>();

  // The web build calls the API from another origin. Bearer token, no cookies, so no credentials.
  app.use(
    "*",
    cors({
      origin: ALLOWED_ORIGINS,
      allowMethods: ["GET", "POST", "OPTIONS"],
      allowHeaders: ["Authorization", "Content-Type"],
      maxAge: 86400,
    }),
  );

  // One deps object per request: tests pass their own, production builds it from the bindings.
  app.use("*", async (c, next) => {
    c.set("deps", deps ?? depsFor(c.env));
    await next();
  });

  app.get("/health", async (c) => {
    // A cheap query proves the D1 binding works.
    await c.env.DB.prepare("SELECT 1").first();
    return c.json({ status: "ok", service: "latte-finance-worker" });
  });

  app.route("/", signup);
  app.route("/", session);
  app.route("/", household);
  app.route("/", account);
  app.route("/", category);
  app.route("/", profile);
  app.route("/", setting);
  app.route("/", transaction);
  app.route("/", recurring);
  app.route("/", loan);
  app.route("/", ccBill);
  app.route("/", budget);
  app.route("/", lendBorrow);
  app.route("/", solms);

  app.notFound((c) => c.json(notFound().toBody(), 404));

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      if (err.status === 429) c.header("Retry-After", "60");
      return c.json(err.toBody(), err.status);
    }
    console.error(err);
    return c.json({ error: { code: "internal", message: "Something went wrong" } }, 500);
  });

  return app;
}
