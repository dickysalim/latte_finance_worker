import type { Hono } from "hono";
import type { AppEnv } from "./http";
import { ApiError, notFound } from "./errors";

/** The error replies every app of this worker shares. */
export function handleErrors(app: Hono<AppEnv>) {
  app.notFound((c) => c.json(notFound().toBody(), 404));

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      if (err.status === 429) c.header("Retry-After", "60");
      return c.json(err.toBody(), err.status);
    }
    console.error(err);
    return c.json({ error: { code: "internal", message: "Something went wrong" } }, 500);
  });
}
