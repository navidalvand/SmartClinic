"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import type { DateTime } from "luxon";
import { CalendarClock, Trash2 } from "lucide-react";
import { Button } from "../ui";
import { calendarEventSchema, type CalendarEvent } from "./contracts";
import { DoctorDialog, DoctorNotice, OfflineNotice, WriteFeedback, useDoctorWrite } from "./controls";
import { defaultBlock, exactInstant, instantInput, intervalLabel } from "./time";

export function BlockEditor({
  event,
  timezone,
  day,
  increment,
  onCancel,
  onSaved,
  onReload,
}: {
  event?: CalendarEvent;
  timezone: string;
  day: DateTime;
  increment: number;
  onCancel: () => void;
  onSaved: (receipt: CalendarEvent) => void;
  onReload: () => void;
}) {
  const [start, setStart] = useState(() =>
    event ? instantInput(event.startAt, timezone) : defaultBlock(timezone, day, increment).start,
  );
  const [end, setEnd] = useState(() =>
    event ? instantInput(event.endAt, timezone) : defaultBlock(timezone, day, increment).end,
  );
  const [reason, setReason] = useState(event?.reason ?? "");
  const [validation, setValidation] = useState<{ field: "start" | "end" | "reason"; message: string } | null>(
    null,
  );
  const [removing, setRemoving] = useState(false);
  const startRef = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLInputElement>(null);
  const reasonRef = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const helpId = useId();
  const save = useDoctorWrite(
    (raw) => calendarEventSchema.parse(raw),
    (result) => onSaved(result),
  );
  const controlsDisabled = save.busy || save.unknown || !save.online;
  const stale = save.error?.code === "STALE_VERSION";

  function validate(field: "start" | "end" | "reason", message: string) {
    setValidation({ field, message });
    ({ start: startRef, end: endRef, reason: reasonRef })[field].current?.focus();
  }

  function submit(form: FormEvent<HTMLFormElement>) {
    form.preventDefault();
    if (controlsDisabled || stale) return;
    if (removing && event) {
      save.submit({
        path: `/doctor/blocks/${event.id}`,
        method: "DELETE",
        body: { expectedVersion: event.version },
      });
      return;
    }
    const a = exactInstant(start, timezone);
    const b = exactInstant(end, timezone);
    if ("error" in a) return validate("start", a.error);
    if ("error" in b) return validate("end", b.error);
    if (Date.parse(a.at) <= Date.now()) return validate("start", "Time blocks must start in the future.");
    if (Date.parse(b.at) <= Date.parse(a.at)) return validate("end", "End must be after start.");
    if (reason.trim().length > 160) return validate("reason", "Use 160 characters or fewer.");
    setValidation(null);
    const body = { startAt: a.at, endAt: b.at, reason: reason.trim() };
    save.submit(
      event
        ? {
            path: `/doctor/blocks/${event.id}`,
            method: "PATCH",
            body: { ...body, expectedVersion: event.version },
          }
        : { path: "/doctor/blocks", method: "POST", body },
    );
  }

  const close = () => {
    if (save.busy || save.unknown) return;
    if (removing) {
      setRemoving(false);
      save.clear();
    } else onCancel();
  };
  return (
    <DoctorDialog
      key={removing ? "removing" : "editing"}
      title={removing ? "Remove time block?" : event ? "Edit time block" : "Block time"}
      busy={save.busy || save.unknown}
      onCancel={close}
    >
      <p className="doctor-dialog-desc doctor-inline">
        <CalendarClock size={17} aria-hidden /> Clinic timezone: {timezone}
      </p>
      <form className="doctor-form" noValidate onSubmit={submit}>
        {removing && event ? (
          <div className="doctor-review">
            <strong>{intervalLabel(event.startAt, event.endAt, timezone)}</strong>
            <p>Removing this block may reopen availability according to your weekly schedule.</p>
          </div>
        ) : (
          <>
            <label className="doctor-field">
              Start date and time
              <input
                className="doctor-input"
                type="datetime-local"
                value={start}
                ref={startRef}
                required
                disabled={controlsDisabled}
                aria-invalid={validation?.field === "start" || undefined}
                aria-describedby={validation?.field === "start" ? errorId : undefined}
                onChange={(change) => {
                  setStart(change.target.value);
                  setValidation(null);
                }}
              />
            </label>
            <label className="doctor-field">
              End date and time
              <input
                className="doctor-input"
                type="datetime-local"
                value={end}
                ref={endRef}
                required
                disabled={controlsDisabled}
                aria-invalid={validation?.field === "end" || undefined}
                aria-describedby={validation?.field === "end" ? errorId : undefined}
                onChange={(change) => {
                  setEnd(change.target.value);
                  setValidation(null);
                }}
              />
            </label>
            <label className="doctor-field">
              <span>
                Reason <span className="doctor-support">(optional)</span>
              </span>
              <input
                className="doctor-input"
                value={reason}
                ref={reasonRef}
                disabled={controlsDisabled}
                maxLength={160}
                aria-invalid={validation?.field === "reason" || undefined}
                aria-describedby={validation?.field === "reason" ? `${helpId} ${errorId}` : helpId}
                onChange={(change) => {
                  setReason(change.target.value);
                  setValidation(null);
                }}
              />
              <span id={helpId} className="doctor-support">
                Avoid including patient or medical information.
              </span>
            </label>
          </>
        )}
        {validation && !removing ? (
          <div id={errorId}>
            <DoctorNotice tone="error" urgent>
              {validation.message}
            </DoctorNotice>
          </div>
        ) : null}
        {!save.online ? <OfflineNotice /> : null}
        <WriteFeedback operation={save} zone={timezone} context="block" onReload={onReload} />
        <div className="doctor-form-actions doctor-form-actions--block">
          {!removing && event && !save.unknown ? (
            <Button
              type="button"
              className="doctor-remove"
              variant="ghost"
              disabled={controlsDisabled || stale}
              onClick={() => {
                save.clear();
                setRemoving(true);
              }}
            >
              <Trash2 size={16} aria-hidden /> Remove time block
            </Button>
          ) : null}
          <Button type="button" variant="outline" disabled={save.busy || save.unknown} onClick={close}>
            {removing ? "Keep time block" : "Cancel"}
          </Button>
          <Button
            type="submit"
            variant={removing ? "danger" : "primary"}
            disabled={controlsDisabled || stale}
          >
            {save.busy
              ? "Saving…"
              : removing
                ? "Remove time block"
                : event
                  ? "Save changes"
                  : "Save time block"}
          </Button>
        </div>
      </form>
    </DoctorDialog>
  );
}
