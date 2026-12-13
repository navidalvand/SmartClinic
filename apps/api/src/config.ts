import { z } from "zod";
const positive = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);
const flag = z.enum(["true", "false"]).transform((v) => v === "true");
const optionalSetting = z.preprocess((v) => (v === "" ? undefined : v), z.string().min(1).optional());
const config = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    DATABASE_URL: z
      .string()
      .url()
      .refine((v) => /^postgres(?:ql)?:\/\//u.test(v)),
    APP_ORIGIN: z
      .string()
      .url()
      .refine((v) => {
        const u = new URL(v);
        return ["https:", "http:"].includes(u.protocol) && u.origin === v;
      })
      .default("http://localhost:3000"),
    PORT: positive(4100, 1, 65535),
    BIND_HOST: z.string().min(1).default("127.0.0.1"),
    SESSION_COOKIE_SECURE: flag.default(false),
    SESSION_TTL_SECONDS: positive(28800, 60, 604800),
    CLINIC_TIMEZONE: z
      .string()
      .refine((v) => {
        try {
          new Intl.DateTimeFormat("en", { timeZone: v });
          return true;
        } catch {
          return false;
        }
      })
      .default("Asia/Tehran"),
    AI_PROVIDER: z.enum(["mock", "openai"]).default("mock"),
    AI_API_KEY: optionalSetting,
    AI_CHAT_MODEL: optionalSetting,
    AI_SAFETY_MODEL: optionalSetting,
    AI_SUMMARY_MODEL: optionalSetting,
    NOTIFICATION_PROVIDER: z.literal("logging").default("logging"),
    WORKER_POLL_INTERVAL_MS: positive(1500, 100, 15000),
  })
  .superRefine((e, ctx) => {
    if (e.NODE_ENV === "production" && (!e.APP_ORIGIN.startsWith("https:") || !e.SESSION_COOKIE_SECURE)) {
      ctx.addIssue({ code: "custom", path: ["APP_ORIGIN"], message: "Secure HTTPS configuration required." });
    }
    if (e.SESSION_COOKIE_SECURE !== e.APP_ORIGIN.startsWith("https:")) {
      ctx.addIssue({
        code: "custom",
        path: ["SESSION_COOKIE_SECURE"],
        message: "Cookie security must match the configured origin scheme.",
      });
    }
    if (
      !e.SESSION_COOKIE_SECURE &&
      !["localhost", "127.0.0.1", "[::1]"].includes(new URL(e.APP_ORIGIN).hostname)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["SESSION_COOKIE_SECURE"],
        message: "Insecure cookies are loopback-only.",
      });
    }
    if (e.AI_PROVIDER === "openai")
      for (const k of ["AI_API_KEY", "AI_CHAT_MODEL", "AI_SAFETY_MODEL", "AI_SUMMARY_MODEL"] as const) {
        if (!e[k])
          ctx.addIssue({ code: "custom", path: [k], message: "Required for the selected provider." });
      }
  });
export function readConfig(env: NodeJS.ProcessEnv = process.env) {
  const result = config.safeParse(env);
  if (!result.success)
    throw new Error(
      "Invalid configuration fields: " + result.error.issues.map((i) => i.path.join(".")).join(", "),
    );
  return result.data;
}
