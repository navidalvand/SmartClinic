import { Controller, Get, Param, Req } from "@nestjs/common";
import { ApiCookieAuth, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import type { Request } from "express";
import { z } from "zod";
import { requireActor } from "./auth";
import { one, transaction } from "./db";
import { ApiError, requestId } from "./http";
import { storedSummary, summaryForDoctor } from "./summary-model";

type SummaryRecord = {
  source_revision: number;
  conversation_id: string | null;
  summary_status: "PENDING" | "READY" | "FAILED" | null;
  structured_summary: unknown;
  updated_at: Date | null;
};

const notFound = () => new ApiError(404, "NOT_FOUND", "Appointment not found.");
@ApiTags("doctor")
@ApiCookieAuth()
@Controller("doctor/appointments")
export class SummaryController {
  @Get(":id/summary")
  @ApiOperation({ summary: "Read a scoped pre-visit summary for the assigned doctor" })
  @ApiNotFoundResponse({ description: "Appointment not found or unavailable to this doctor" })
  @ApiOkResponse({ description: "Current summary revision; no raw transcript or message identifiers" })
  async read(@Req() req: Request, @Param("id") id: string) {
    const actor = await requireActor(req, "DOCTOR");
    if (!z.string().uuid().safeParse(id).success || !actor.doctorId) throw notFound();
    const doctorId = actor.doctorId;

    return transaction(async (client) => {
      // The assignment and summary revision are read under a calendar row
      // share lock; an in-flight reschedule cannot switch authorization mid-read.
      const row = await one<SummaryRecord>(
        client,
        `
        SELECT a.source_revision, a.conversation_id, s.status AS summary_status,
          s.structured_summary, s.updated_at
        FROM calendar_entries a
        LEFT JOIN appointment_summaries s ON s.appointment_id = a.id
          AND s.source_revision = a.source_revision
        WHERE a.id = $1 AND a.doctor_id = $2 AND a.kind = 'APPOINTMENT'
          AND a.status IN ('CONFIRMED','COMPLETED')
        FOR SHARE OF a
      `,
        [id, doctorId],
      );
      if (!row) throw notFound();

      const scope = row.conversation_id ? "BOOKING_CONVERSATION" : "NO_BOOKING_CONVERSATION";
      const basis = { sourceRevision: row.source_revision, sourceScope: scope };
      const unavailable = (status: "PENDING" | "FAILED") => ({
        ...basis,
        status,
        generatedAt: null,
        mode: null,
        summary: null,
      });
      if (row.summary_status !== "READY")
        return unavailable(row.summary_status === "FAILED" ? "FAILED" : "PENDING");
      const parsed = storedSummary.safeParse(row.structured_summary);
      if (!parsed.success || !row.updated_at) return unavailable("FAILED");

      await client.query(
        `
        INSERT INTO summary_access_events (appointment_id,source_revision,doctor_id,trace_id)
        VALUES ($1,$2,$3,$4)
      `,
        [id, row.source_revision, doctorId, requestId(req)],
      );

      // Explicit allowlisted display schema strips internal provenance and raw
      // message identifiers before data crosses the clinician API boundary.
      return {
        ...basis,
        status: "READY",
        mode: parsed.data.mode,
        generatedAt: row.updated_at.toISOString(),
        summary: summaryForDoctor.parse(parsed.data),
      };
    });
  }
}
