import { Controller, Get } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { db, one } from "./db";
import { ApiError } from "./http";

@ApiTags("clinic")
@Controller("clinic")
export class ClinicController {
  @Get()
  async settings() {
    const settings = await one(
      db,
      `SELECT name,address,phone,timezone,cancellation_policy AS "cancellationPolicy",
      opening_hours AS "openingHours",arrival_guidance AS "arrivalGuidance",
      emergency_contact_text AS "emergencyContactText",updated_at AS "updatedAt" FROM clinic_settings WHERE id=1`,
    );
    if (!settings)
      throw new ApiError(503, "CLINIC_NOT_CONFIGURED", "Clinic information is temporarily unavailable.");
    return settings;
  }
  @Get("faqs")
  async faqs() {
    const result =
      await db.query(`SELECT id,question,approved_answer AS answer,category,revision FROM faq_entries
      WHERE active ORDER BY category LIMIT 100`);
    return { faqs: result.rows };
  }
}
