"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarClock, CalendarPlus, ChevronRight, Clock3, Plus, Trash2 } from "lucide-react";
import { api } from "../../lib/api";
import { useSession } from "../../lib/session";
import { Button } from "../ui";
import { BlockEditor } from "./block-editor";
import {
  calendarSchema,
  weeklyRulesSchema,
  type CalendarEvent,
  type WeeklyRule,
  type WeeklyRules,
} from "./contracts";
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
import { asRange, clinicToday, intervalLabel, weekdays } from "./time";

type RuleRow = WeeklyRule & { clientId: string };
type Draft = { revision: number; rows: RuleRow[] };
function toRows(rules: WeeklyRule[]) {
  return rules.map((rule, index): RuleRow => ({
    ...rule,
    clientId: `${rule.localWeekday}-${index}-${rule.localStart}`,
  }));
}
function toRule({ localWeekday, localStart, localEnd }: RuleRow): WeeklyRule {
  return { localWeekday, localStart, localEnd };
}
function minutes(value: string) {
  const match = /^(\d\d):(\d\d)$/.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : -1;
}
function timeOf(minute: number) {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}
function times(step: number, end = false) {
  const result: string[] = [];
  for (let minute = end ? step : 0; minute <= (end ? 1440 : 1439); minute += step)
    result.push(timeOf(minute));
  return result;
}

function checkRules(rows: RuleRow[], step: number) {
  for (const { day, label } of weekdays) {
    const current = rows
      .filter((entry) => entry.localWeekday === day)
      .sort((a, b) => a.localStart.localeCompare(b.localStart));
    let before = 0;
    for (const row of current) {
      const start = minutes(row.localStart);
      const end = minutes(row.localEnd);
      if (start < 0 || end <= start || end > 1440 || start % step || end % step) {
        return {
          day,
          message: `${label}: choose a start and later end on the ${step}-minute grid. Split overnight hours at midnight.`,
        };
      }
      if (start < before) return { day, message: `${label}: working intervals must not overlap.` };
      before = end;
    }
  }
  return null;
}

function WeeklyAvailability({
  settings,
  scope,
  status,
  onSaved,
}: {
  settings: WeeklyRules;
  scope: string;
  status: "current" | "stale";
  onSaved: (receipt: WeeklyRules) => void;
}) {
  const router = useRouter();
  const client = useQueryClient();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [discard, setDiscard] = useState<{ href?: string } | null>(null);
  const [error, setError] = useState<{ day: number; message: string } | null>(null);
  const validationRef = useRef<HTMLDivElement>(null);
  const draftRows = draft?.rows ?? toRows(settings.rules);
  const startTimes = times(settings.slotIncrementMinutes);
  const endTimes = times(settings.slotIncrementMinutes, true);
  const dirty = Boolean(draft);
  const save = useDoctorWrite(
    (raw) => weeklyRulesSchema.parse(raw),
    (result) => {
      setDraft(null);
      onSaved(result);
    },
  );
  const changed = draft && draft.revision !== settings.revision;
  const stale =
    changed ||
    save.error?.code === "STALE_REVISION" ||
    save.error?.code === "STALE_VERSION" ||
    save.error?.code === "STALE_SCHEDULE";
  const controlsDisabled = save.busy || save.unknown || !save.online || status === "stale";
  const enableDiscard = () => {
    if (!save.unknown && !save.busy) setDiscard({});
  };

  useEffect(() => {
    if (!dirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    const intercept = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      if (!(event.target instanceof Element)) return;
      const link = event.target.closest("a[href]") as HTMLAnchorElement | null;
      if (!link || link.target || link.origin !== location.origin) return;
      if (!link.pathname.startsWith("/doctor/") || link.pathname === location.pathname) return;
      event.preventDefault();
      event.stopPropagation();
      if (!save.busy && !save.unknown) setDiscard({ href: `${link.pathname}${link.search}` });
    };
    window.addEventListener("beforeunload", beforeUnload);
    document.addEventListener("click", intercept, true);
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      document.removeEventListener("click", intercept, true);
    };
  }, [dirty, save.busy, save.unknown]);

  const modify = (next: (rows: RuleRow[]) => RuleRow[]) => {
    if (controlsDisabled) return;
    setError(null);
    setDraft((old) => ({
      revision: old?.revision ?? settings.revision,
      rows: next(old?.rows ?? toRows(settings.rules)),
    }));
  };
  const blankRule = (day: number, seed = false): RuleRow => ({
    localWeekday: day,
    localStart: seed ? (startTimes.find((time) => time >= "09:00") ?? "") : "",
    localEnd: seed ? (endTimes.find((time) => time >= "17:00") ?? "") : "",
    clientId: crypto.randomUUID(),
  });
  function submit(form: FormEvent<HTMLFormElement>) {
    form.preventDefault();
    if (!draft || stale || controlsDisabled) return;
    const problem = checkRules(draft.rows, settings.slotIncrementMinutes);
    if (problem) {
      setError(problem);
      requestAnimationFrame(() => validationRef.current?.focus());
      return;
    }
    const rules = draft.rows
      .map(toRule)
      .sort((a, b) => a.localWeekday - b.localWeekday || a.localStart.localeCompare(b.localStart));
    save.submit({
      path: "/doctor/availability-rules",
      method: "PUT",
      body: { rules, revision: draft.revision },
    });
  }

  return (
    <section className="doctor-panel doctor-weekly-panel" aria-labelledby="doctor-weekly-heading">
      <header className="doctor-section-header">
        <h2 id="doctor-weekly-heading">Weekly hours</h2>
        <p>Set the usual hours when patients can book with you.</p>
        <div className="doctor-facts">
          <span>
            <Clock3 size={15} aria-hidden /> {settings.appointmentDurationMinutes} minute visits
          </span>
          <span>{settings.slotIncrementMinutes} minute increments</span>
        </div>
      </header>
      <form className="doctor-weekly-form" noValidate onSubmit={submit}>
        <div className="doctor-weekly-days">
          {weekdays.map(({ day, label }) => {
            const rows = draftRows.filter((rule) => rule.localWeekday === day);
            return (
              <fieldset key={day} className="doctor-weekday" disabled={controlsDisabled}>
                <legend className="sr-only">{label}</legend>
                <div className="doctor-weekday-header">
                  <label>
                    <input
                      type="checkbox"
                      checked={rows.length > 0}
                      aria-label={`Working ${label}`}
                      onChange={(change) => {
                        const enabled = change.target.checked;
                        const first = enabled ? blankRule(day, true) : null;
                        modify((previous) =>
                          first
                            ? [...previous, first]
                            : previous.filter((entry) => entry.localWeekday !== day),
                        );
                      }}
                    />
                    <strong>{label}</strong>
                  </label>
                  {rows.length === 0 ? <span className="doctor-support">Not working</span> : null}
                </div>
                {rows.length > 0 ? (
                  <div className="doctor-weekday-hours">
                    {rows.map((entry, index) => (
                      <div className="doctor-weekday-interval" key={entry.clientId}>
                        {(["localStart", "localEnd"] as const).map((field) => {
                          const name = field === "localStart" ? "start" : "end";
                          const values = field === "localStart" ? startTimes : endTimes;
                          return (
                            <label className="doctor-field" key={field}>
                              {name === "start" ? "Start" : "End"}
                              <select
                                className="doctor-input"
                                aria-label={`${label} interval ${index + 1} ${name}`}
                                aria-invalid={error?.day === day || undefined}
                                value={entry[field]}
                                onChange={(change) => {
                                  const value = change.target.value;
                                  modify((previous) =>
                                    previous.map((item) =>
                                      item.clientId === entry.clientId ? { ...item, [field]: value } : item,
                                    ),
                                  );
                                }}
                              >
                                <option value="">Select</option>
                                {!values.includes(entry[field]) && entry[field] ? (
                                  <option value={entry[field]}>{entry[field]}</option>
                                ) : null}
                                {values.map((value) => (
                                  <option key={value} value={value}>
                                    {value === "24:00" ? "24:00 (midnight)" : value}
                                  </option>
                                ))}
                              </select>
                            </label>
                          );
                        })}
                        <Button
                          variant="ghost"
                          type="button"
                          className="doctor-interval-remove"
                          aria-label={`Remove ${label} interval ${index + 1}`}
                          onClick={() =>
                            modify((previous) => previous.filter((item) => item.clientId !== entry.clientId))
                          }
                        >
                          <Trash2 size={17} aria-hidden />
                        </Button>
                      </div>
                    ))}
                    {rows.length < 8 ? (
                      <button
                        className="doctor-text-button doctor-inline"
                        type="button"
                        aria-label={`Add interval on ${label}`}
                        onClick={() => {
                          const next = blankRule(day);
                          modify((previous) => [...previous, next]);
                        }}
                      >
                        <Plus size={16} aria-hidden /> Add interval
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </fieldset>
            );
          })}
        </div>
        {changed ? (
          <DoctorNotice tone="warning" urgent>
            <p>Your saved hours changed in another session. Load the current version before saving.</p>
            <button type="button" className="doctor-text-button" onClick={enableDiscard}>
              Load current version
            </button>
          </DoctorNotice>
        ) : null}
        {error ? (
          <div ref={validationRef} tabIndex={-1}>
            <DoctorNotice tone="error" urgent>
              {error.message}
            </DoctorNotice>
          </div>
        ) : null}
        <WriteFeedback operation={save} zone={settings.timezone} context="rules" onReload={enableDiscard} />
        <footer className="doctor-weekly-footer">
          <div className="doctor-support">
            {dirty ? "Unsaved changes" : `Saved schedule · Revision ${settings.revision}`}
          </div>
          <div className="doctor-form-actions">
            {dirty && !save.unknown ? (
              <Button variant="outline" type="button" disabled={save.busy} onClick={enableDiscard}>
                Discard changes
              </Button>
            ) : null}
            <Button type="submit" disabled={!dirty || Boolean(stale) || controlsDisabled}>
              {save.busy ? "Saving…" : "Save weekly hours"}
            </Button>
          </div>
        </footer>
      </form>
      {discard ? (
        <DoctorDialog
          title="Discard unsaved hours?"
          onCancel={() => setDiscard(null)}
          footer={
            <>
              <Button variant="outline" onClick={() => setDiscard(null)}>
                Keep editing
              </Button>
              <Button
                variant="danger"
                onClick={() => {
                  const href = discard.href;
                  setDiscard(null);
                  setDraft(null);
                  setError(null);
                  save.clear();
                  if (href) router.push(href);
                  else void client.invalidateQueries({ queryKey: doctorKeys.rules(scope) });
                }}
              >
                Discard changes
              </Button>
            </>
          }
        >
          <p>Changing pages or loading the saved version will remove your unsaved edits.</p>
        </DoctorDialog>
      ) : null}
    </section>
  );
}

export function ScheduleScreen() {
  const { actor } = useSession();
  const scope = actor.userId;
  const client = useQueryClient();
  const online = useOnline();
  const [editor, setEditor] = useState<"new" | CalendarEvent | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const schedule = useQuery({
    queryKey: doctorKeys.rules(scope),
    queryFn: async ({ signal }) =>
      weeklyRulesSchema.parse(await api<unknown>("/doctor/availability-rules", { signal })),
    staleTime: 15000,
  });
  const zone = schedule.data?.timezone;
  const today = zone ? clinicToday(zone) : null;
  const range = today ? asRange(today, today.plus({ days: 30 })) : null;
  const upcoming = useQuery({
    queryKey: doctorKeys.calendar(scope, range?.from, range?.to),
    queryFn: async ({ signal }) => {
      if (!range) throw new Error("Upcoming range unavailable");
      const next = new URLSearchParams({ from: range.from, to: range.to });
      const received = calendarSchema.parse(await api<unknown>(`/doctor/calendar?${next}`, { signal }));
      if (received.timezone !== zone) throw new Error("Calendar timezone changed");
      return received.events
        .filter((entry) => entry.status !== "CANCELED")
        .sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
    },
    enabled: Boolean(range) && !schedule.isError,
    staleTime: 15000,
  });
  const blocks =
    upcoming.data?.filter((item) => item.kind === "BLOCK" && Date.parse(item.endAt) > Date.now()) ?? [];
  const reloadBlocks = () => {
    setEditor(null);
    void client.invalidateQueries({ queryKey: doctorKeys.calendar(scope) });
  };
  const canEdit = Boolean(upcoming.isSuccess && !upcoming.isFetching && !schedule.isError && online);
  return (
    <div className="doctor-workspace">
      <Heading
        eyebrow="Doctor workspace"
        title="Schedule"
        description="Manage recurring hours and time away."
        aside={
          zone ? (
            <span className="doctor-zone">
              <Clock3 size={16} aria-hidden />
              {zone}
            </span>
          ) : null
        }
      />
      {note ? <DoctorNotice tone="success">{note}</DoctorNotice> : null}
      {!online ? <OfflineNotice /> : null}
      {schedule.isPending ? <DoctorLoading label="Loading your weekly hours…" /> : null}
      {schedule.isError ? (
        <ErrorPanel
          summary={
            schedule.data
              ? "Your last loaded hours may have changed. Refresh before making changes."
              : "Your scheduling settings could not be loaded."
          }
          retry={schedule.refetch}
          error={schedule.error}
        />
      ) : null}
      {schedule.data && zone && today ? (
        <div className="doctor-schedule-layout">
          <WeeklyAvailability
            settings={schedule.data}
            scope={scope}
            status={schedule.isError ? "stale" : "current"}
            onSaved={(result) => {
              client.setQueryData(doctorKeys.rules(scope), result);
              setNote("Weekly hours saved.");
              void client.invalidateQueries({ queryKey: doctorKeys.rules(scope) });
              void client.invalidateQueries({ queryKey: doctorKeys.calendar(scope) });
            }}
          />
          <section className="doctor-panel doctor-blocks-panel" aria-labelledby="doctor-upcoming-blocks">
            <header className="doctor-section-header">
              <h2 id="doctor-upcoming-blocks">Time blocks</h2>
              <p>Time away in the next 30 days.</p>
              <Button
                type="button"
                disabled={!canEdit}
                data-doctor-focus-fallback
                onClick={() => {
                  setNote(null);
                  setEditor("new");
                }}
              >
                <CalendarPlus size={17} aria-hidden /> Block time
              </Button>
            </header>
            {upcoming.isPending && !schedule.isError ? <DoctorLoading label="Loading time blocks…" /> : null}
            {upcoming.isError ? (
              <ErrorPanel
                summary="Time blocks could not be loaded."
                retry={upcoming.refetch}
                error={upcoming.error}
              />
            ) : null}
            {!upcoming.isError && !upcoming.isPending && blocks.length === 0 ? (
              <div className="doctor-empty doctor-empty--compact">
                <CalendarClock size={23} aria-hidden />
                <strong>No upcoming time blocks</strong>
                <p>Block time for a break or when you’re away.</p>
              </div>
            ) : null}
            {!upcoming.isError && blocks.length > 0 ? (
              <ul className="doctor-blocks-list" role="list">
                {blocks.map((event) => (
                  <li key={event.id}>
                    <button
                      className="doctor-block-list-button"
                      type="button"
                      disabled={!canEdit}
                      onClick={() => {
                        setNote(null);
                        setEditor(event);
                      }}
                    >
                      <span>
                        <strong>{event.reason || "Blocked time"}</strong>
                        <span>{intervalLabel(event.startAt, event.endAt, zone)}</span>
                      </span>
                      <ChevronRight size={18} aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
        </div>
      ) : null}
      {editor && zone && today && schedule.data ? (
        <BlockEditor
          timezone={zone}
          day={today}
          increment={schedule.data.slotIncrementMinutes}
          event={editor === "new" ? undefined : editor}
          onCancel={() => setEditor(null)}
          onReload={reloadBlocks}
          onSaved={(receipt) => {
            setNote(receipt.status === "CANCELED" ? "Time block removed." : "Time block saved.");
            reloadBlocks();
          }}
        />
      ) : null}
    </div>
  );
}
