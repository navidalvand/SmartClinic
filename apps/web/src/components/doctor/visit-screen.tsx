"use client";

import Link from "next/link";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  CalendarClock,
  CalendarDays,
  Check,
  Clock3,
  FileText,
  RefreshCw,
  ShieldCheck,
  UserRound,
} from "lucide-react";
import { z } from "zod";
import { ApiError, api } from "../../lib/api";
import { useSession } from "../../lib/session";
import { Button, StatusBadge } from "../ui";
import { appointmentSchema, summarySchema, type DoctorAppointment, type DoctorSummary } from "./contracts";
import {
  DoctorDialog,
  DoctorLoading,
  DoctorNotice,
  ErrorPanel,
  Heading,
  OfflineNotice,
  WriteFeedback,
  doctorKeys,
  useDoctorWrite,
  useOnline,
} from "./controls";
import { calendarHref, dateOnly, intervalLabel, intervalTime, timeOnly, type CalendarDate } from "./time";

const receipt = z.object({
  id: z.string().uuid(),
  status: z.literal("COMPLETED"),
  version: z.number().int().positive(),
});

function initials(name: string | null | undefined) {
  return (
    name
      ?.trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => Array.from(part)[0] ?? "")
      .join("")
      .toUpperCase() ?? ""
  );
}

function unavailable(error: unknown) {
  return error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 404);
}

function SummaryContent({ data, zone }: { data: Extract<DoctorSummary, { status: "READY" }>; zone: string }) {
  const { summary } = data;
  const lists = [
    { label: "Reported symptoms", items: summary.reportedSymptoms },
    { label: "Reported concerns", items: summary.reportedConcerns },
    { label: "Patient-provided context", items: summary.patientProvidedContext },
    { label: "Questions for doctor", items: summary.questionsForDoctor },
    { label: "Missing information", items: summary.missingInformation },
  ];
  return (
    <>
      <div className="doctor-summary-disclosure">
        <ShieldCheck size={18} aria-hidden />
        <div>
          <strong>
            {data.mode === "deterministic"
              ? "Automatically generated from patient-reported information. Not clinically verified."
              : "AI-generated from patient-reported information. Not clinically verified."}
          </strong>
          <p>
            {data.mode === "mock"
              ? "Deterministic demo provider · "
              : data.mode === "deterministic"
                ? "Deterministic summary, no model call · "
                : ""}
            Revision {data.sourceRevision} ·{" "}
            {data.sourceScope === "BOOKING_CONVERSATION" ? "Booking conversation" : "No booking conversation"}
          </p>
        </div>
      </div>
      <dl className="doctor-summary-facts">
        <div>
          <dt>Reason for visit</dt>
          <dd>{summary.reasonForVisit || "Not reported."}</dd>
        </div>
        {summary.reportedOnsetOrDuration && summary.reportedOnsetOrDuration.toLowerCase() !== "not stated" ? (
          <div>
            <dt>Reported onset or duration</dt>
            <dd>{summary.reportedOnsetOrDuration}</dd>
          </div>
        ) : null}
        {lists
          .filter(({ label, items }) => items.length || label === "Reported symptoms")
          .map(({ label, items }) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>
                {items.length ? (
                  <ul role="list">
                    {items.map((item, index) => (
                      <li key={index}>{item}</li>
                    ))}
                  </ul>
                ) : (
                  "No symptoms were reported during booking."
                )}
              </dd>
            </div>
          ))}
      </dl>
      <p className="doctor-support doctor-summary-time">
        Generated{" "}
        <time dateTime={data.generatedAt}>
          {dateOnly(data.generatedAt, zone)}, {timeOnly(data.generatedAt, zone)}
        </time>{" "}
        · {zone}
      </p>
    </>
  );
}

function CompleteVisit({
  appointment,
  onClose,
  onReload,
  onSaved,
}: {
  appointment: DoctorAppointment;
  onClose: () => void;
  onReload: () => void;
  onSaved: () => void;
}) {
  const save = useDoctorWrite((raw) => {
    const result = receipt.parse(raw);
    if (result.id !== appointment.id || result.version <= appointment.version)
      throw new Error("Unusable appointment receipt");
    return result;
  }, onSaved);
  const allowAction = !save.busy && !save.unknown && save.online && save.error?.code !== "STALE_VERSION";
  return (
    <DoctorDialog
      title="Mark appointment complete?"
      onCancel={onClose}
      busy={save.busy || save.unknown}
      footer={
        <>
          <Button variant="outline" type="button" onClick={onClose} disabled={save.busy || save.unknown}>
            Keep current status
          </Button>
          <Button
            type="button"
            disabled={!allowAction}
            onClick={() => {
              save.submit({
                path: `/doctor/appointments/${appointment.id}/complete`,
                method: "POST",
                body: { expectedVersion: appointment.version },
              });
            }}
          >
            {save.busy ? "Saving…" : "Mark complete"}
          </Button>
        </>
      }
    >
      <div className="doctor-review">
        <strong>{intervalLabel(appointment.startAt, appointment.endAt, appointment.timezone)}</strong>
        <p>Clinic timezone: {appointment.timezone}</p>
      </div>
      {!save.online ? <OfflineNotice /> : null}
      <WriteFeedback operation={save} zone={appointment.timezone} context="complete" onReload={onReload} />
    </DoctorDialog>
  );
}

export function VisitScreen({ id, back }: { id: string; back?: CalendarDate }) {
  const { actor } = useSession();
  const client = useQueryClient();
  const online = useOnline();
  const [dialog, setDialog] = useState(false);
  const [updated, setUpdated] = useState(false);
  const [startPolling] = useState(() => Date.now());
  const scope = actor.userId;
  const valid = z.string().uuid().safeParse(id).success;
  const appointment = useQuery({
    queryKey: doctorKeys.appointment(scope, id),
    queryFn: async ({ signal }) =>
      appointmentSchema.parse(await api<unknown>(`/appointments/${id}`, { signal })),
    enabled: valid,
    staleTime: 15000,
  });
  const active = appointment.data?.status === "CONFIRMED" || appointment.data?.status === "COMPLETED";
  const summary = useQuery({
    queryKey: doctorKeys.summary(scope, id),
    queryFn: async ({ signal }) =>
      summarySchema.parse(await api<unknown>(`/doctor/appointments/${id}/summary`, { signal })),
    enabled: valid && active && !appointment.isError,
    staleTime: 6000,
    refetchInterval: (query) =>
      query.state.data?.status === "PENDING" && Date.now() - startPolling < 60000 ? 3000 : false,
    refetchIntervalInBackground: false,
  });
  const omitted = !valid || unavailable(appointment.error) || (active && unavailable(summary.error));
  const app = omitted || appointment.isError ? null : appointment.data;
  const backHref = calendarHref(back, id);
  const refresh = () => {
    setDialog(false);
    void appointment.refetch();
    void client.invalidateQueries({ queryKey: doctorKeys.calendar(scope) });
  };
  return (
    <div className="doctor-workspace doctor-visit">
      <Link href={backHref} prefetch={false} className="doctor-back-link">
        <ArrowLeft size={17} aria-hidden /> Back to calendar
      </Link>
      <Heading
        eyebrow="Doctor workspace"
        title="Appointment details"
        description="Review this visit and the patient’s booking information."
        aside={
          app ? (
            <span className="doctor-zone">
              <Clock3 size={16} aria-hidden />
              {app.timezone}
            </span>
          ) : null
        }
      />
      {updated ? <DoctorNotice tone="success">Appointment marked complete.</DoctorNotice> : null}
      {!online ? <OfflineNotice /> : null}
      {omitted ? <ErrorPanel summary="This appointment is unavailable." /> : null}
      {!omitted && appointment.isPending ? <DoctorLoading label="Loading appointment…" /> : null}
      {!omitted && appointment.isError ? (
        <ErrorPanel
          summary="The appointment could not be loaded."
          retry={appointment.refetch}
          error={appointment.error}
        />
      ) : null}
      {app ? (
        <div className="doctor-visit-layout">
          <section className="doctor-panel doctor-visit-card" aria-labelledby="doctor-visit-heading">
            <header className="doctor-section-header doctor-section-header--split">
              <h2 id="doctor-visit-heading">Appointment</h2>
              <StatusBadge status={app.status} />
            </header>
            <div className="doctor-visit-identity">
              <span className="doctor-avatar" aria-hidden>
                {initials(app.patientName) || <UserRound size={20} />}
              </span>
              <div>
                <strong>{app.patientName || "Patient appointment"}</strong>
                <p>Patient</p>
              </div>
            </div>
            <dl className="doctor-visit-facts">
              <div>
                <dt className="doctor-fact-label">
                  <CalendarDays size={16} aria-hidden />
                  Visit time
                </dt>
                <dd>
                  <time dateTime={app.startAt}>{dateOnly(app.startAt, app.timezone)}</time>
                  <span>{intervalTime(app.startAt, app.endAt, app.timezone)}</span>
                  <span className="doctor-support">{app.timezone}</span>
                </dd>
              </div>
              <div>
                <dt className="doctor-fact-label">
                  <FileText size={16} aria-hidden />
                  Reference
                </dt>
                <dd className="doctor-reference">{app.id}</dd>
              </div>
            </dl>
            {app.canComplete && app.status === "CONFIRMED" ? (
              <div className="doctor-visit-actions">
                <Button
                  type="button"
                  variant="outline"
                  data-doctor-focus-fallback
                  disabled={appointment.isFetching || !online}
                  onClick={() => setDialog(true)}
                >
                  <Check size={17} aria-hidden /> Mark complete
                </Button>
              </div>
            ) : null}
          </section>
          <section className="doctor-panel doctor-summary" aria-labelledby="doctor-summary-heading">
            <header className="doctor-section-header doctor-section-header--split">
              <div>
                <h2 id="doctor-summary-heading">Patient-reported information</h2>
                <p>Pre-visit summary · No raw transcript</p>
              </div>
              {active ? (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={!online || summary.isFetching}
                  onClick={() => {
                    void summary.refetch();
                  }}
                  aria-label="Refresh patient summary"
                >
                  <RefreshCw size={17} aria-hidden />
                </Button>
              ) : null}
            </header>
            {!active ? (
              <DoctorNotice>Patient summary isn’t available for this appointment.</DoctorNotice>
            ) : null}
            {active && summary.isError ? (
              <ErrorPanel
                summary="The summary could not be loaded. The appointment record is separate."
                retry={summary.refetch}
                error={summary.error}
              />
            ) : null}
            {active && !summary.isError && (summary.isPending || summary.data?.status === "PENDING") ? (
              <div className="doctor-summary-wait">
                <CalendarClock size={23} aria-hidden />
                <p role="status">Preparing patient summary…</p>
                <span className="doctor-support">
                  You can return to your calendar. Refresh to check the latest progress.
                </span>
              </div>
            ) : null}
            {active && !summary.isError && summary.data?.status === "FAILED" ? (
              <DoctorNotice tone="warning">
                Patient summary is unavailable.
                {app.status === "CONFIRMED" ? " The appointment is still confirmed." : ""}
              </DoctorNotice>
            ) : null}
            {active && !summary.isError && summary.data?.status === "READY" ? (
              <SummaryContent data={summary.data} zone={app.timezone} />
            ) : null}
          </section>
        </div>
      ) : null}
      {app && dialog ? (
        <CompleteVisit
          appointment={app}
          onClose={() => setDialog(false)}
          onReload={refresh}
          onSaved={() => {
            setUpdated(true);
            refresh();
          }}
        />
      ) : null}
    </div>
  );
}
