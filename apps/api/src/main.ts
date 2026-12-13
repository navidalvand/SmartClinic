import "reflect-metadata";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { type NestExpressApplication } from "@nestjs/platform-express";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { json, type NextFunction, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { AuthController } from "./auth";
import { ChatController } from "./chat";
import { ClinicController } from "./clinic";
import { ScheduleController } from "./schedule";
import { SummaryController } from "./summary";
import { HealthController } from "./health";
import { SafeExceptionFilter } from "./http";
import { readConfig } from "./config";
import { db } from "./db";
import { configuredPriceBook } from "./telemetry";
import { assertProviderConfig } from "../../../packages/ai-provider/src/index";

@Module({
  controllers: [
    HealthController,
    ClinicController,
    AuthController,
    ScheduleController,
    ChatController,
    SummaryController,
  ],
})
class AppModule {}

export async function createApp(): Promise<NestExpressApplication> {
  const config = readConfig();
  assertProviderConfig();
  configuredPriceBook();
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: false,
    logger: false,
    bodyParser: false,
    abortOnError: false,
  });
  app.disable("x-powered-by");
  app.set("trust proxy", false);
  app.setGlobalPrefix("api/v1");
  app.use((req: Request, res: Response, next: NextFunction) => {
    const id = randomUUID();
    res.locals.requestId = id;
    res.setHeader("X-Request-Id", id);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    if (config.SESSION_COOKIE_SECURE) res.setHeader("Strict-Transport-Security", "max-age=31536000");
    if (req.method === "TRACE" || req.method === "CONNECT") {
      res
        .status(405)
        .json({
          error: {
            code: "METHOD_NOT_ALLOWED",
            message: "This request method is not supported.",
            requestId: id,
          },
        });
      return;
    }
    next();
  });
  app.use(json({ limit: "24kb", strict: true, inflate: false }));
  app.use((error: Error & { type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    const status =
      error.type === "entity.too.large" ? 413 : error.type === "encoding.unsupported" ? 415 : 400;
    const code =
      status === 413 ? "PAYLOAD_TOO_LARGE" : status === 415 ? "UNSUPPORTED_MEDIA_TYPE" : "INVALID_REQUEST";
    res
      .status(status)
      .json({
        error: { code, message: "The request body could not be accepted.", requestId: res.locals.requestId },
      });
  });
  app.useGlobalFilters(new SafeExceptionFilter());
  const openapi = new DocumentBuilder()
    .setTitle("SmartClinic Demo API")
    .setVersion("1.0.0")
    .setDescription(
      "Synthetic scheduling assessment; no medical advice. Authenticated mutations require Origin and X-CSRF-Token. Booking writes require explicit, scoped proposal confirmation.",
    )
    .addCookieAuth(config.SESSION_COOKIE_SECURE ? "__Host-smartclinic_session" : "smartclinic_session")
    .addApiKey({ type: "apiKey", in: "header", name: "X-CSRF-Token" }, "csrf")
    .build();
  if (config.NODE_ENV !== "production") {
    const express = app.getHttpAdapter().getInstance();
    express.get("/api/v1/openapi.json", (_req: Request, res: Response) => {
      res.json(SwaggerModule.createDocument(app, openapi));
    });
  }
  await app.init();
  return app;
}

async function start(): Promise<void> {
  const config = readConfig();
  const app = await createApp();
  await app.listen(config.PORT, config.BIND_HOST);
  console.info(JSON.stringify({ event: "api_started", port: config.PORT, mode: config.AI_PROVIDER }));
  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    const deadline = setTimeout(() => process.exit(1), 8000).unref();
    try {
      await app.close();
      await db.end();
    } finally {
      clearTimeout(deadline);
    }
  }
  process.once("SIGINT", () => void stop().catch(() => process.exit(1)));
  process.once("SIGTERM", () => void stop().catch(() => process.exit(1)));
}

if (require.main === module) {
  void start().catch(() => {
    console.error(JSON.stringify({ event: "api_start_failed", code: "CHECK_CONFIGURATION_OR_PORT" }));
    process.exitCode = 1;
    void db.end().catch(() => {});
  });
}
