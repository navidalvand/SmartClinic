import { Controller, Get, Req, ServiceUnavailableException } from "@nestjs/common";
import { timingSafeEqual } from "node:crypto";
import type { Request } from "express";
import { one, db } from "./db";
import { ApiError } from "./http";

function allowed(req: Request): boolean {
  const credential = process.env.INTERNAL_READINESS_TOKEN;
  if (credential) {
    const expected = Buffer.from(`Bearer ${credential}`);
    const supplied = Buffer.from(req.get("authorization") ?? "");
    return expected.length === supplied.length && timingSafeEqual(expected, supplied);
  }
  if (process.env.NODE_ENV === "production") return false;
  return (
    ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") &&
    !req.get("x-forwarded-host") &&
    !req.get("x-forwarded-for")
  );
}

@Controller("health")
export class HealthController {
  @Get("live")
  live() {
    return { status: "ok" };
  }

  @Get("ready")
  async ready(@Req() req: Request) {
    if (!allowed(req)) throw new ApiError(404, "NOT_FOUND", "This record was not found.");
    try {
      const probe = await one<{ ready: boolean }>(
        db,
        `SELECT
        EXISTS(SELECT 1 FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL)
        AND EXISTS(SELECT 1 FROM worker_heartbeats WHERE updated_at >= clock_timestamp() - interval '62 seconds')
        AS ready`,
      );
      if (probe?.ready) return { status: "ok" };
    } catch {
      /* Do not disclose dependency details on this endpoint. */
    }
    throw new ServiceUnavailableException();
  }
}
