import {
  ArrowRight,
  CalendarCheck,
  CalendarDays,
  Check,
  ChevronRight,
  Clock3,
  MapPin,
  UserRound,
} from "lucide-react";
import Link from "next/link";
import { Alert, Button, DateTimeLabel, Panel, StatusBadge } from "../../components/ui";
import { intervalText, type Appointment, type Clinic } from "../../lib/types";
import type { ActionKind, Proposal, Ui } from "./contracts";

export type ReviewState =
  | { type: "idle" }
  | { type: "confirming"; action: Proposal; key: string }
  | { type: "checking"; action: Proposal; key: string }
  | { type: "unknown"; action: Proposal; key: string; safeRetry?: boolean; message?: string }
  | { type: "rejected"; action: Proposal; message: string }
  | { type: "dismissed"; action: Proposal }
  | { type: "committed"; action: Proposal; appointment: Appointment };

export function BookingReceipt({
  appointment,
  kind,
  historical = false,
}: {
  appointment: Appointment;
  kind: ActionKind;
  historical?: boolean;
}) {
  const title =
    kind === "CANCEL"
      ? "Appointment canceled"
      : kind === "RESCHEDULE"
        ? "Appointment changed"
        : "Appointment confirmed";
  return (
    <Panel className="receipt">
      <div className="card-kicker">
        <span className="kicker-icon success">
          <Check size={18} aria-hidden="true" />
        </span>
        {historical ? "Previous appointment receipt" : "Recorded in your appointments"}
      </div>
      <div className="review-top">
        <div>
          <h3>{title}</h3>
          <p className="receipt-doctor">{appointment.doctorName}</p>
        </div>
        <StatusBadge status={appointment.status} />
      </div>
      <DateTimeLabel {...appointment} />
      <div className="receipt-ref">
        <span>Appointment reference</span>
        <code>{appointment.id}</code>
      </div>
      {historical && (
        <p className="caption">
          This receipt shows the outcome at the time. Open the appointment for its latest status.
        </p>
      )}
      <Link
        prefetch={false}
        href={`/patient/appointments/${encodeURIComponent(appointment.id)}`}
        className="btn btn-ghost btn-md"
      >
        View appointment <ArrowRight size={16} aria-hidden="true" />
      </Link>
    </Panel>
  );
}

export function ChoiceCards({
  ui,
  selecting,
  onSelect,
}: {
  ui: Extract<Ui, { type: "DOCTOR_OPTIONS" | "SLOT_OPTIONS" | "APPOINTMENT_OPTIONS" }>;
  selecting: boolean;
  onSelect: (id: string, label: string) => void;
}) {
  if (ui.type === "SLOT_OPTIONS") {
    const groups = new Map<string, { heading: string; date: string; slots: typeof ui.slots }>();
    for (const slot of ui.slots.slice(0, 6)) {
      const label = intervalText(slot.startAt, slot.endAt, slot.timezone);
      const key = `${slot.doctorId}/${label.date}`;
      const group = groups.get(key) ?? { heading: slot.doctorName, date: label.date, slots: [] };
      group.slots.push(slot);
      groups.set(key, group);
    }
    return (
      <div className="stack stack-sm chat-card-list">
        <p className="caption">Available now. These times are not reserved until you confirm.</p>
        {groups.size === 0 && (
          <p className="muted">No available times for this search. Ask for another date or clinician.</p>
        )}
        {[...groups.values()].map(({ heading, date, slots }) => (
          <Panel key={slots[0]?.optionId} className="slot-group">
            <div className="slot-heading">
              <span className="list-item-icon">
                <CalendarDays size={18} aria-hidden="true" />
              </span>
              <div>
                <h3>{heading}</h3>
                <p className="caption">{date}</p>
              </div>
            </div>
            <div className="slot-options">
              {slots.map((slot) => {
                const label = intervalText(slot.startAt, slot.endAt, slot.timezone);
                return (
                  <Button
                    key={slot.optionId}
                    variant="outline"
                    aria-label={`Choose ${label.time}, ${label.date}, ${slot.doctorName}`}
                    disabled={selecting}
                    onClick={() =>
                      onSelect(slot.optionId, `Selected ${slot.doctorName}, ${label.date}, ${label.time}.`)
                    }
                  >
                    <Clock3 size={15} aria-hidden="true" />
                    {label.time}
                  </Button>
                );
              })}
            </div>
            <p className="caption">
              {slots[0] && intervalText(slots[0].startAt, slots[0].endAt, slots[0].timezone).zone}
            </p>
          </Panel>
        ))}
      </div>
    );
  }
  if (ui.type === "DOCTOR_OPTIONS")
    return (
      <div className="choice-grid chat-card-list">
        {ui.doctors.length === 0 && (
          <p className="muted">No clinicians match this search. Try another specialty.</p>
        )}
        {ui.doctors.slice(0, 6).map((doctor) => (
          <Button
            key={doctor.optionId}
            className="choice-button"
            variant="outline"
            disabled={selecting}
            onClick={() => onSelect(doctor.optionId, `Selected ${doctor.name}.`)}
          >
            <span className="list-item-icon">
              <UserRound size={18} aria-hidden="true" />
            </span>
            <span className="choice-copy">
              <b>{doctor.name}</b>
              <span>{doctor.specialty}</span>
            </span>
            <ChevronRight size={18} aria-hidden="true" />
          </Button>
        ))}
      </div>
    );
  return (
    <div className="choice-grid chat-card-list">
      {ui.appointments.length === 0 && (
        <p className="muted">No matching appointments are available to review.</p>
      )}
      {ui.appointments.slice(0, 6).map((item) =>
        item.optionId ? (
          <Button
            key={item.optionId}
            className="choice-button"
            variant="outline"
            disabled={selecting}
            onClick={() => {
              if (item.optionId) onSelect(item.optionId, `Selected the appointment with ${item.doctorName}.`);
            }}
          >
            <span className="list-item-icon">
              <CalendarDays size={18} aria-hidden="true" />
            </span>
            <span className="choice-copy">
              <b>{item.doctorName}</b>
              <DateTimeLabel {...item} compact />
            </span>
            <ChevronRight size={18} aria-hidden="true" />
          </Button>
        ) : (
          <Panel key={item.id} className="row">
            <span className="list-item-icon">
              <CalendarDays size={18} aria-hidden="true" />
            </span>
            <div className="choice-copy">
              <b>{item.doctorName}</b>
              <DateTimeLabel {...item} compact />
            </div>
            <Link prefetch={false} href={`/patient/appointments/${item.id}`} className="btn btn-ghost btn-md">
              View details
            </Link>
          </Panel>
        ),
      )}
    </div>
  );
}

export function ActionReview({
  action,
  state,
  clinic,
  disabled,
  expired,
  available,
  confirm,
  dismiss,
  reconcile,
}: {
  action: Proposal;
  state: ReviewState;
  clinic?: Clinic | undefined;
  disabled: boolean;
  expired: boolean;
  available: boolean;
  confirm: () => void;
  dismiss: () => void;
  reconcile: () => void;
}) {
  const isCancel = action.kind === "CANCEL";
  const isMove = action.kind === "RESCHEDULE";
  if (state.type === "committed")
    return <BookingReceipt appointment={state.appointment} kind={action.kind} />;
  if (state.type === "dismissed")
    return (
      <Alert tone="info" title="Review closed">
        Closing the review does not change an appointment.
      </Alert>
    );
  if (state.type === "rejected")
    return (
      <Alert tone="warning" title="This appointment change was not confirmed">
        {state.message}
      </Alert>
    );
  const unknown = state.type === "unknown" || state.type === "checking";
  const confirming = state.type === "confirming";
  const expiry = new Intl.DateTimeFormat("en-GB", {
    timeZone: action.timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(action.expiresAt));
  return (
    <Panel
      className="action-review"
      aria-label={isCancel ? "Cancellation review" : "Appointment review"}
      aria-busy={confirming || state.type === "checking" || undefined}
    >
      <div className="card-kicker">
        <span className="kicker-icon">
          <CalendarCheck size={18} aria-hidden="true" />
        </span>
        Review required
      </div>
      <h3>
        {isCancel
          ? "Cancel this appointment?"
          : isMove
            ? "Review appointment change"
            : "Review your appointment"}
      </h3>
      <p className="caption">
        {isCancel
          ? "This visit is only canceled after you confirm and we verify the result."
          : isMove
            ? "Your original time stays booked until the change is confirmed."
            : "This time is not booked yet."}
      </p>
      {action.previous && (
        <div className="review-slot review-slot-previous">
          <span className="caption">Original appointment</span>
          <b>{action.previous.doctorName}</b>
          <DateTimeLabel {...action.previous} />
        </div>
      )}
      <div className="review-slot">
        <span className="caption">
          {isCancel ? "Appointment to cancel" : isMove ? "Proposed new appointment" : "Proposed appointment"}
        </span>
        <b>{action.doctorName}</b>
        <DateTimeLabel {...action} />
      </div>
      {clinic?.address && (
        <p className="row caption">
          <MapPin size={16} aria-hidden="true" />
          {clinic.address}
        </p>
      )}
      {isCancel && clinic?.cancellationPolicy && <p className="caption">{clinic.cancellationPolicy}</p>}
      {unknown ? (
        <div className="stack stack-sm">
          <Alert tone="warning" title="We could not verify the outcome">
            {state.type === "unknown" && state.message
              ? state.message
              : "Check the outcome of this exact request. Do not start a new appointment change yet."}
          </Alert>
          <div className="row">
            <Button variant="outline" busy={state.type === "checking"} onClick={reconcile}>
              Check outcome
            </Button>
            {state.type === "unknown" && state.safeRetry && available && !expired && (
              <Button variant={isCancel ? "danger" : "primary"} onClick={confirm}>
                Retry this confirmation
              </Button>
            )}
          </div>
        </div>
      ) : expired ? (
        <Alert tone="warning" title="This review expired">
          Check your appointment status before asking for fresh options.
        </Alert>
      ) : (
        <>
          <p className="caption">
            Available to review until {expiry} clinic time. We check availability again when you confirm.
          </p>
          <div className="row">
            <Button
              disabled={disabled || !available}
              variant={isCancel ? "danger" : "primary"}
              busy={confirming}
              onClick={confirm}
            >
              {confirming
                ? "Confirming…"
                : isCancel
                  ? "Cancel appointment"
                  : isMove
                    ? "Confirm change"
                    : "Confirm booking"}
            </Button>
            <Button disabled={disabled || confirming} variant="ghost" onClick={dismiss}>
              {isCancel ? "Keep appointment" : "Dismiss"}
            </Button>
          </div>
        </>
      )}
    </Panel>
  );
}
