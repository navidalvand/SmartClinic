"use client";

import FullCalendar from "@fullcalendar/react";
import timeGrid from "@fullcalendar/timegrid";
import luxonPlugin from "@fullcalendar/luxon3";
import { DateTime } from "luxon";
import type { CalendarEvent, WeeklyRule } from "./contracts";
import { intervalLabel, intervalTime } from "./time";
import { eventDescription, eventName } from "./event-text";

const plugins = [timeGrid, luxonPlugin];

function workingBounds(events: CalendarEvent[], rules: WeeklyRule[], zone: string) {
  const hour = (value: string) => Number(value.slice(0, 2));
  let start = rules.length ? Math.max(0, Math.min(...rules.map((rule) => hour(rule.localStart))) - 1) : 8;
  let end = rules.length ? Math.min(24, Math.max(...rules.map((rule) => hour(rule.localEnd))) + 1) : 18;
  for (const event of events) {
    const a = DateTime.fromISO(event.startAt, { zone });
    const b = DateTime.fromISO(event.endAt, { zone });
    if (!a.hasSame(b, "day")) {
      start = 0;
      end = 24;
      break;
    }
    start = Math.min(start, a.hour);
    end = Math.max(end, b.hour + (b.minute || b.second ? 1 : 0));
  }
  return { min: `${String(start).padStart(2, "0")}:00:00`, max: `${String(end).padStart(2, "0")}:00:00` };
}

export default function DoctorCalendarGrid({
  date,
  view,
  timezone,
  events,
  rules,
  onEvent,
}: {
  date: string;
  view: "day" | "week";
  timezone: string;
  events: CalendarEvent[];
  rules: WeeklyRule[];
  onEvent: (event: CalendarEvent) => void;
}) {
  const bounds = workingBounds(events, rules, timezone);
  const eventById = new Map(events.map((event) => [event.id, event]));
  return (
    <div className="doctor-calendar-grid" aria-label={view === "day" ? "Day calendar" : "Week calendar"}>
      <FullCalendar
        plugins={plugins}
        initialView={view === "day" ? "timeGridDay" : "timeGridWeek"}
        initialDate={date}
        timeZone={timezone}
        firstDay={1}
        headerToolbar={false}
        allDaySlot={false}
        editable={false}
        selectable={false}
        eventInteractive
        nowIndicator
        expandRows
        height="auto"
        slotMinTime={bounds.min}
        slotMaxTime={bounds.max}
        slotDuration="00:30:00"
        slotLabelInterval="01:00:00"
        slotLabelFormat={{ hour: "2-digit", minute: "2-digit", hour12: false }}
        dayHeaderFormat={{ weekday: "short", day: "numeric" }}
        eventTimeFormat={{ hour: "2-digit", minute: "2-digit", hour12: false }}
        eventMinHeight={0}
        slotEventOverlap={false}
        displayEventEnd
        businessHours={rules.map((rule) => ({
          daysOfWeek: [rule.localWeekday],
          startTime: rule.localStart,
          endTime: rule.localEnd,
        }))}
        events={events.map((event) => ({
          id: event.id,
          start: event.startAt,
          end: event.endAt,
          title: eventName(event),
          classNames: [`doctor-grid-event--${event.kind === "BLOCK" ? "block" : event.status.toLowerCase()}`],
        }))}
        eventDidMount={({ el, event }) => {
          const entry = eventById.get(event.id);
          if (!entry) return;
          const name = `${eventDescription(entry)}: ${eventName(entry)}, ${intervalLabel(entry.startAt, entry.endAt, timezone)}, ${timezone}`;
          el.setAttribute("aria-label", name);
          el.setAttribute("role", "button");
          el.dataset.calendarEvent = entry.id;
          el.addEventListener("keydown", (keyEvent) => {
            if (keyEvent.key === " ") {
              keyEvent.preventDefault();
              el.click();
            }
          });
        }}
        eventClick={({ event, jsEvent }) => {
          jsEvent.preventDefault();
          const entry = eventById.get(event.id);
          if (entry) onEvent(entry);
        }}
        eventContent={({ event }) => {
          const entry = eventById.get(event.id);
          return entry ? (
            <div className="doctor-grid-event">
              <strong>{eventDescription(entry)}</strong>
              <span>{event.title}</span>
              <time dateTime={entry.startAt}>{intervalTime(entry.startAt, entry.endAt, timezone)}</time>
            </div>
          ) : null;
        }}
      />
    </div>
  );
}
