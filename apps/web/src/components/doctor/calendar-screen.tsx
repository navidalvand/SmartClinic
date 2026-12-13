"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CalendarDays,
  CalendarPlus,
  ChevronLeft,
  ChevronRight,
  Clock3,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { api } from "../../lib/api";
import { useSession } from "../../lib/session";
import { Button } from "../ui";
import { BlockEditor } from "./block-editor";
import { eventDescription, eventName } from "./event-text";
import { calendarSchema, weeklyRulesSchema, type CalendarEvent } from "./contracts";
import {
  DoctorLoading,
  DoctorNotice,
  ErrorPanel,
  Heading,
  OfflineNotice,
  doctorKeys,
  useOnline,
} from "./controls";
import {
  appointmentHref,
  calendarHref,
  calendarRange,
  clinicToday,
  dateOnly,
  intervalLabel,
  intervalTime,
  isCalendarView,
  parseDate,
  rangeLabel,
  type CalendarDate,
  type CalendarView,
} from "./time";

const DoctorCalendarGrid = dynamic(() => import("./calendar-grid"), {
  ssr: false,
  loading: () => <DoctorLoading label="Loading the calendar grid…" />,
});

const labels: { label: string; value: CalendarView }[] = [
  { label: "Day", value: "day" },
  { label: "Week", value: "week" },
  { label: "Agenda", value: "agenda" },
];

function Agenda({
  events,
  timezone,
  selection,
  from,
  editable,
  onBlock,
}: {
  events: CalendarEvent[];
  timezone: string;
  selection: CalendarDate;
  from: string;
  editable: boolean;
  onBlock: (event: CalendarEvent) => void;
}) {
  const grouped = new Map<string, CalendarEvent[]>();
  for (const event of events) {
    const date = dateOnly(Date.parse(event.startAt) < Date.parse(from) ? from : event.startAt, timezone);
    grouped.set(date, [...(grouped.get(date) ?? []), event]);
  }
  return (
    <div className="doctor-agenda">
      {Array.from(grouped, ([date, dayEvents]) => (
        <section className="doctor-agenda-day" key={date}>
          <h3>{date}</h3>
          <ul role="list">
            {dayEvents.map((event) => {
              const type = eventDescription(event);
              const name = eventName(event);
              const accessible = `${type}: ${name}, ${intervalLabel(event.startAt, event.endAt, timezone)}, ${timezone}`;
              const body = (
                <>
                  <time dateTime={event.startAt} className="doctor-event-time">
                    {Date.parse(event.startAt) < Date.parse(from)
                      ? intervalLabel(event.startAt, event.endAt, timezone)
                      : intervalTime(event.startAt, event.endAt, timezone)}
                  </time>
                  <span className="doctor-event-main">
                    <span className="doctor-event-type">{type}</span>
                    <strong>{name}</strong>
                  </span>
                  <ChevronRight className="doctor-event-arrow" aria-hidden size={18} />
                </>
              );
              return (
                <li key={event.id}>
                  {event.kind === "BLOCK" ? (
                    <button
                      className="doctor-agenda-event doctor-agenda-event--block"
                      type="button"
                      aria-label={accessible}
                      data-calendar-event={event.id}
                      disabled={!editable}
                      onClick={() => onBlock(event)}
                    >
                      {body}
                    </button>
                  ) : (
                    <Link
                      href={appointmentHref(event.id, selection)}
                      prefetch={false}
                      className={`doctor-agenda-event doctor-agenda-event--${event.status.toLowerCase()}`}
                      aria-label={accessible}
                      data-calendar-event={event.id}
                    >
                      {body}
                    </Link>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

export function CalendarScreen({
  initialDate,
  initialView,
  focusEvent,
}: {
  initialDate?: string;
  initialView?: string;
  focusEvent?: string;
}) {
  const { actor } = useSession();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useOnline();
  const [pickedView, setPickedView] = useState<CalendarView | null>(() =>
    isCalendarView(initialView) ? initialView : null,
  );
  const [pickedDate, setPickedDate] = useState<string | undefined>(initialDate);
  const [isNarrow, setIsNarrow] = useState<boolean | null>(null);
  const [editor, setEditor] = useState<"new" | CalendarEvent | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const restored = useRef(false);
  const scope = actor.userId;
  const rules = useQuery({
    queryKey: doctorKeys.rules(scope),
    queryFn: async ({ signal }) =>
      weeklyRulesSchema.parse(await api<unknown>("/doctor/availability-rules", { signal })),
    staleTime: 15000,
  });
  const zone = rules.data?.timezone;
  const view = isNarrow && pickedView === "week" ? "agenda" : (pickedView ?? (isNarrow ? "agenda" : "week"));
  const date = useMemo(
    () => (zone ? (parseDate(pickedDate, zone) ?? clinicToday(zone)) : null),
    [pickedDate, zone],
  );
  const range = date && isNarrow !== null ? calendarRange(date, view) : null;
  const dayLabel = date?.toISODate();
  const selection = dayLabel ? { date: dayLabel, view } : null;
  const calendar = useQuery({
    queryKey: doctorKeys.calendar(scope, range?.from, range?.to),
    queryFn: async ({ signal }) => {
      if (!range) throw new Error("Calendar range unavailable");
      const next = new URLSearchParams({ from: range.from, to: range.to });
      const incoming = calendarSchema.parse(await api<unknown>(`/doctor/calendar?${next}`, { signal }));
      if (incoming.timezone !== zone) throw new Error("Calendar timezone changed");
      return incoming.events
        .filter((event) => event.status !== "CANCELED")
        .sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
    },
    enabled: Boolean(range) && !rules.isError,
    staleTime: 15000,
  });
  useEffect(() => {
    const query = window.matchMedia("(max-width: 767px)");
    const update = () => setIsNarrow(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (!focusEvent || restored.current || !calendar.data || calendar.isError) return;
    if (!calendar.data.some((event) => event.id === focusEvent)) return;
    const restore = () => {
      const match = Array.from(document.querySelectorAll<HTMLElement>("[data-calendar-event]")).find(
        (target) => target.dataset.calendarEvent === focusEvent,
      );
      if (!match) return false;
      match.focus();
      restored.current = true;
      if (selection) window.history.replaceState(null, "", calendarHref(selection));
      return true;
    };
    if (restore()) return;
    const observer = new MutationObserver(() => {
      if (restore()) observer.disconnect();
    });
    observer.observe(document.querySelector("#doctor-calendar-content") ?? document.body, {
      childList: true,
      subtree: true,
    });
    return () => observer.disconnect();
  }, [calendar.data, calendar.isError, focusEvent, selection]);

  const select = (day: string, next: CalendarView) => {
    if (!zone || !parseDate(day, zone)) return;
    setPickedDate(day);
    setPickedView(next);
    window.history.replaceState(null, "", calendarHref({ date: day, view: next }));
  };
  const nudge = (direction: -1 | 1) => {
    const next = date?.plus({ days: direction * (view === "day" ? 1 : 7) }).toISODate();
    if (next) select(next, view);
  };
  const onBlock = (event: CalendarEvent) => {
    if (!online || calendar.isError || rules.isError || calendar.isFetching) return;
    setMessage(null);
    setEditor(event);
  };
  const reload = () => {
    setEditor(null);
    void queryClient.invalidateQueries({ queryKey: doctorKeys.calendar(scope) });
  };
  const canEdit = Boolean(
    date && rules.data && calendar.isSuccess && !calendar.isFetching && !rules.isError && online,
  );
  const result = calendar.data ?? [];
  const count = result.filter((event) => event.kind === "APPOINTMENT" && event.status === "CONFIRMED").length;

  return (
    <div className="doctor-workspace">
      <Heading
        eyebrow="Doctor workspace"
        title="Calendar"
        description="Review your appointments and protect time in your schedule."
        aside={
          zone ? (
            <span className="doctor-zone">
              <Clock3 size={16} aria-hidden />
              {zone}
            </span>
          ) : null
        }
      />
      {!online ? <OfflineNotice /> : null}
      {message ? <DoctorNotice tone="success">{message}</DoctorNotice> : null}
      {rules.isError ? (
        <ErrorPanel
          summary="Your scheduling settings could not be loaded."
          retry={rules.refetch}
          error={rules.error}
        />
      ) : null}
      {!rules.isError && !zone ? <DoctorLoading label="Loading clinic hours…" /> : null}
      {zone && selection && !rules.isError ? (
        <section
          className="doctor-panel doctor-calendar"
          id="doctor-calendar-content"
          aria-labelledby="doctor-calendar-range"
        >
          <div className="doctor-toolbar">
            <div className="doctor-date-tools">
              <Button
                variant="outline"
                type="button"
                onClick={() => {
                  const today = clinicToday(zone).toISODate();
                  if (today) select(today, view);
                }}
              >
                Today
              </Button>
              <div className="doctor-arrows" aria-label="Move through calendar" role="group">
                <Button
                  variant="ghost"
                  type="button"
                  aria-label="Previous interval"
                  onClick={() => nudge(-1)}
                >
                  <ChevronLeft size={18} aria-hidden />
                </Button>
                <Button variant="ghost" type="button" aria-label="Next interval" onClick={() => nudge(1)}>
                  <ChevronRight size={18} aria-hidden />
                </Button>
              </div>
              <label className="doctor-date-label">
                <span className="sr-only">Calendar date</span>
                <input
                  className="doctor-input"
                  type="date"
                  value={selection.date}
                  onChange={(change) => select(change.target.value, view)}
                />
              </label>
            </div>
            <div className="doctor-view-tools">
              <div className="doctor-view-switch" role="group" aria-label="Calendar view">
                {labels
                  .filter(({ value }) => !(isNarrow && value === "week"))
                  .map(({ label, value }) => (
                    <button
                      type="button"
                      key={value}
                      aria-pressed={view === value}
                      onClick={() => select(selection.date, value)}
                    >
                      {label}
                    </button>
                  ))}
              </div>
              <Button
                variant="primary"
                type="button"
                disabled={!canEdit}
                data-doctor-focus-fallback
                onClick={() => {
                  setMessage(null);
                  setEditor("new");
                }}
              >
                <CalendarPlus size={18} aria-hidden /> Block time
              </Button>
            </div>
          </div>
          <div className="doctor-calendar-top">
            <div>
              <h2 id="doctor-calendar-range">{range ? rangeLabel(range, view) : "Clinic schedule"}</h2>
              {!calendar.isPending && !calendar.isError && online ? (
                <p>{count === 1 ? "1 confirmed appointment" : `${count} confirmed appointments`}</p>
              ) : null}
            </div>
            <Button
              type="button"
              variant="ghost"
              disabled={calendar.isFetching || !online}
              onClick={() => {
                void calendar.refetch();
              }}
              aria-label="Refresh calendar"
            >
              <RefreshCw size={17} aria-hidden />
            </Button>
          </div>
          {calendar.isPending ? <DoctorLoading /> : null}
          {calendar.isError ? (
            <ErrorPanel
              summary="The calendar could not be loaded. No events are shown until it is verified."
              retry={calendar.refetch}
              error={calendar.error}
            />
          ) : null}
          {!calendar.isPending && !calendar.isError ? (
            <div className="doctor-calendar-body">
              {!online && result.length > 0 ? (
                <p className="doctor-support">Last loaded schedule. Changes may not be reflected.</p>
              ) : null}
              {view !== "agenda" ? (
                <DoctorCalendarGrid
                  key={`${selection.date}:${view}:${zone}`}
                  date={selection.date}
                  view={view}
                  timezone={zone}
                  rules={rules.data?.rules ?? []}
                  events={result}
                  onEvent={(event) =>
                    event.kind === "BLOCK"
                      ? onBlock(event)
                      : router.push(appointmentHref(event.id, selection))
                  }
                />
              ) : result.length > 0 ? (
                <Agenda
                  events={result}
                  timezone={zone}
                  selection={selection}
                  from={range?.from ?? selection.date}
                  editable={canEdit}
                  onBlock={onBlock}
                />
              ) : null}
              {result.length === 0 ? (
                <div className="doctor-empty">
                  <CalendarDays size={23} aria-hidden />
                  <strong>No appointments in this range</strong>
                  <p>Choose another date to review your schedule or block a future time.</p>
                </div>
              ) : null}
            </div>
          ) : null}
          <div className="doctor-legend" aria-label="Calendar key">
            <span>
              <i className="doctor-key doctor-key--visit" aria-hidden /> Appointment
            </span>
            <span>
              <i className="doctor-key doctor-key--block" aria-hidden /> Blocked time
            </span>
            {view !== "agenda" ? (
              <span>
                <i className="doctor-key doctor-key--outside" aria-hidden /> Outside working hours
              </span>
            ) : null}
            <span>
              <ShieldCheck size={14} aria-hidden /> Your calendar only
            </span>
          </div>
        </section>
      ) : null}
      {editor && zone && date && rules.data ? (
        <BlockEditor
          timezone={zone}
          day={date}
          increment={rules.data.slotIncrementMinutes}
          event={editor === "new" ? undefined : editor}
          onCancel={() => setEditor(null)}
          onReload={reload}
          onSaved={(result) => {
            setMessage(result.status === "CANCELED" ? "Time block removed." : "Time block saved.");
            reload();
          }}
        />
      ) : null}
    </div>
  );
}
