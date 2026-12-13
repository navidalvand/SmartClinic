import type { CalendarEvent } from "./contracts";

export function eventDescription(event: CalendarEvent) {
  return event.kind === "BLOCK"
    ? "Blocked time"
    : event.status === "COMPLETED"
      ? "Completed appointment"
      : "Appointment";
}

export function eventName(event: CalendarEvent) {
  if (event.kind === "BLOCK") return event.reason || "Time unavailable";
  return event.patientName || "Patient appointment";
}
