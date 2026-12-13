import { randomUUID } from "node:crypto";
import { enqueueForAppointment } from "./worker-jobs";
import { db } from "./db";
import { hashPassword, passwordWithinBounds, verifyPassword } from "./auth-password";

type Person = {
  email: string;
  name: string;
  role: "PATIENT" | "DOCTOR";
  passwordVariable: string;
  specialty?: string;
  shifts?: readonly (readonly [number, string, string])[];
};

const people: readonly Person[] = [
  {
    email: "patient@example.test",
    name: "Jamie Example",
    role: "PATIENT",
    passwordVariable: "DEMO_PATIENT_PASSWORD",
  },
  {
    email: "casey@example.test",
    name: "Casey Example",
    role: "PATIENT",
    passwordVariable: "DEMO_PATIENT_PASSWORD_2",
  },
  {
    email: "maya.ellis@example.test",
    name: "Dr. Maya Ellis",
    role: "DOCTOR",
    passwordVariable: "DEMO_DOCTOR_PASSWORD_1",
    specialty: "General practice",
    shifts: [0, 1, 2, 3, 4, 6].map((day) => [day, "09:00", "15:00"] as const),
  },
  {
    email: "noah.lane@example.test",
    name: "Dr. Noah Lane",
    role: "DOCTOR",
    passwordVariable: "DEMO_DOCTOR_PASSWORD_2",
    specialty: "Dermatology",
    shifts: [0, 1, 2, 3, 4, 6].map((day) => [day, "10:00", "16:00"] as const),
  },
  {
    email: "lina.park@example.test",
    name: "Dr. Lina Park",
    role: "DOCTOR",
    passwordVariable: "DEMO_DOCTOR_PASSWORD_3",
    specialty: "Family medicine",
    shifts: [0, 1, 2, 3, 4, 6].map((day) => [day, "11:00", "17:00"] as const),
  },
];

const CLINIC = "Smart Clinic (Synthetic Demo)";
const ADDRESS = "100 Example Way, Demo District (illustrative address; do not visit).";
const HOURS =
  "Saturday through Thursday, 09:00–17:00 in clinic time. Individual doctor hours vary. Closed Friday.";
const ARRIVAL = "For the demo, review the date, time, and clinician in your appointment details.";
const CANCELLATION = "You can reschedule or cancel before the scheduled start at no charge in this demo.";
const EMERGENCY =
  "Your symptoms may require urgent medical attention. Contact local emergency services now or seek immediate emergency medical care. Do not wait for a clinic appointment.";

const faqs = [
  ["hours", "What are the clinic hours?", HOURS],
  ["location", "Where is the clinic?", ADDRESS],
  [
    "phone",
    "What is the clinic phone number?",
    "This synthetic demo has no phone number. Contact your actual clinic for real care.",
  ],
  ["arrival", "What should I know before arriving?", ARRIVAL],
  [
    "specialties",
    "Which specialties are available?",
    "The demo clinic offers general practice, dermatology, and family medicine.",
  ],
  [
    "booking",
    "How do I book?",
    "Choose an available appointment in the assistant, review the details, and confirm.",
  ],
  ["cancellation", "How do I change or cancel an appointment?", CANCELLATION],
] as const;

class SeedBlocked extends Error {}

async function seedDemo(): Promise<void> {
  if (process.env.DEMO_SEED_ENABLED !== "true" || process.env.NODE_ENV === "production") {
    throw new SeedBlocked(
      "Synthetic seeding requires DEMO_SEED_ENABLED=true and a non-production environment.",
    );
  }
  const timezone = process.env.CLINIC_TIMEZONE ?? "Asia/Tehran";
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone }).format(0);
  } catch {
    throw new SeedBlocked("CLINIC_TIMEZONE must name a valid IANA timezone.");
  }

  const secrets = people.map(({ passwordVariable }) => {
    const password = process.env[passwordVariable];
    if (!password || !passwordWithinBounds(password)) {
      throw new SeedBlocked(`${passwordVariable} must be a locally chosen 12–128 character password.`);
    }
    return password;
  });
  if (new Set(secrets).size !== people.length) {
    throw new SeedBlocked("Use a distinct local password for each synthetic account.");
  }
  const prepared = await Promise.all(
    people.map(async (person, index) => {
      const password = secrets[index];
      if (!password) throw new SeedBlocked("A configured demo password is missing.");
      return { person, password, encoded: await hashPassword(password) };
    }),
  );

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('smartclinic:synthetic-seed:v1'))");
    const existing = (
      await client.query<{ name: string; timezone: string }>(
        "SELECT name, timezone FROM clinic_settings WHERE id=1 FOR UPDATE",
      )
    ).rows[0];
    if (existing && (existing.name !== CLINIC || existing.timezone !== timezone)) {
      throw new SeedBlocked("Refusing to overwrite an existing clinic or change its timezone from seed.");
    }
    if (!existing) {
      await client.query(
        `INSERT INTO clinic_settings(
           id,name,address,phone,timezone,cancellation_policy,emergency_contact_text,opening_hours,arrival_guidance
         ) VALUES (1,$1,$2,NULL,$3,$4,$5,$6,$7)`,
        [CLINIC, ADDRESS, timezone, CANCELLATION, EMERGENCY, HOURS, ARRIVAL],
      );
    }
    for (const [category, question, answer] of faqs) {
      await client.query(
        `INSERT INTO faq_entries(category,question,approved_answer)
         VALUES ($1,$2,$3) ON CONFLICT(category) DO NOTHING`,
        [category, question, answer],
      );
    }

    let newExamplePatient: string | undefined;
    let exampleDoctor: string | undefined;
    for (const { person, password, encoded } of prepared) {
      const row = (
        await client.query<{ id: string }>(
          `INSERT INTO users(normalized_email,password_hash,role,display_name)
         VALUES ($1,$2,$3,$4) ON CONFLICT(normalized_email) DO NOTHING RETURNING id`,
          [person.email, encoded, person.role, person.name],
        )
      ).rows[0];
      let userId: string;
      if (row) {
        userId = row.id;
      } else {
        const previous = (
          await client.query<{
            id: string;
            role: string;
            display_name: string;
            active: boolean;
            password_hash: string;
          }>(
            "SELECT id,role,display_name,active,password_hash FROM users WHERE normalized_email=$1 FOR SHARE",
            [person.email],
          )
        ).rows[0];
        if (
          !previous ||
          previous.role !== person.role ||
          previous.display_name !== person.name ||
          !previous.active ||
          !(await verifyPassword(previous.password_hash, password))
        ) {
          throw new SeedBlocked(
            "An existing fixture account does not match. Use the original local credentials or a new disposable demo database.",
          );
        }
        userId = previous.id;
      }

      if (person.role === "PATIENT") {
        if (row && person.email === "casey@example.test") newExamplePatient = userId;
        await client.query(
          "INSERT INTO patient_safety_states(patient_id) VALUES ($1) ON CONFLICT(patient_id) DO NOTHING",
          [userId],
        );
        continue;
      }
      const doctor = (
        await client.query<{ id: string }>(
          `INSERT INTO doctors(user_id,specialty,public_profile)
         VALUES ($1,$2,$3::jsonb) ON CONFLICT(user_id) DO NOTHING RETURNING id`,
          [
            userId,
            person.specialty,
            JSON.stringify({ bio: "Synthetic clinician for the Smart Clinic demo." }),
          ],
        )
      ).rows[0];
      if (person.email === "lina.park@example.test") exampleDoctor = doctor?.id;
      if (!doctor) continue; // Do not overwrite any doctor-modified schedule on rerun.
      for (const [day, start, end] of person.shifts ?? []) {
        await client.query(
          `INSERT INTO availability_rules(doctor_id,local_weekday,local_start,local_end)
           VALUES ($1,$2,$3::time,$4::time)`,
          [doctor.id, day, start, end],
        );
      }
      if (person.email === "maya.ellis@example.test") {
        // Create one obviously synthetic future block, in clinic time.
        await client.query(
          `WITH example AS (
             SELECT (((clock_timestamp() AT TIME ZONE $2)::date + 3) + TIME '12:00') AT TIME ZONE $2 AS start_at
           )
           INSERT INTO calendar_entries(doctor_id,kind,start_at,end_at,reason)
           SELECT $1,'BLOCK',start_at,start_at + INTERVAL '30 minutes','Demo planning time' FROM example`,
          [doctor.id, timezone],
        );
      }
    }
    if (newExamplePatient && exampleDoctor) {
      // Only executed on fresh fixture provisioning; never touches a real or preexisting visit.
      const conversationId = randomUUID(),
        turnId = randomUUID(),
        appointmentId = randomUUID();
      await client.query("INSERT INTO conversations(id,patient_id) VALUES($1,$2)", [
        conversationId,
        newExamplePatient,
      ]);
      await client.query(
        "INSERT INTO chat_turns(id,conversation_id,client_message_id,status) VALUES($1,$2,$3,'SUCCEEDED')",
        [turnId, conversationId, randomUUID()],
      );
      await client.query(
        "INSERT INTO messages(conversation_id,turn_id,role,content,sequence) VALUES($1,$2,'USER',$3,1)",
        [conversationId, turnId, "I'd like to arrange a routine synthetic demo visit."],
      );
      await client.query(
        `WITH clinic_day AS (
          SELECT (clock_timestamp() AT TIME ZONE $3)::date + n AS d
          FROM generate_series(3,9) n
          WHERE EXTRACT(DOW FROM (clock_timestamp() AT TIME ZONE $3)::date + n)<>5
          ORDER BY n LIMIT 1
        ), slot AS (
          SELECT (d + TIME '13:15') AT TIME ZONE $3 AS start_at FROM clinic_day
        )
        INSERT INTO calendar_entries(id,doctor_id,kind,patient_id,start_at,end_at,conversation_id,source_start_sequence,source_cutoff_sequence)
        SELECT $1,$2,'APPOINTMENT',$4,start_at,start_at + INTERVAL '30 minutes',$5,1,1 FROM slot`,
        [appointmentId, exampleDoctor, timezone, newExamplePatient, conversationId],
      );
      await enqueueForAppointment(client, appointmentId, randomUUID());
    }
    await client.query("COMMIT");
    console.log(
      "Synthetic clinic ready: two patients, three doctors. Use your locally configured passwords.",
    );
    for (const { email, role, passwordVariable } of people)
      console.log(`${role} ${email} (${passwordVariable})`);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

void seedDemo()
  .catch((error: unknown) => {
    // Do not serialize DB exception context, connection strings or environment.
    console.error(
      error instanceof SeedBlocked
        ? error.message
        : "Synthetic seeding failed; check the migrated demo database and configuration.",
    );
    process.exitCode = 1;
  })
  .finally(() => db.end());
