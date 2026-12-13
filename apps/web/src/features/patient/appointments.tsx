"use client";

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, CalendarClock, CalendarDays, MapPin, UserRound } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import {
  Alert,
  Button,
  DateTimeLabel,
  EmptyState,
  ErrorState,
  LoadingState,
  Panel,
  StatusBadge,
} from "../../components/ui";
import { api, ApiError } from "../../lib/api";
import { useSession } from "../../lib/session";
import { appointmentSchema, type Appointment } from "../../lib/types";
import { ContactLink } from "./clinic";
import { appointmentListSchema } from "./contracts";
import { useClinic, useConversations } from "./queries";
import { SchedulingRestriction } from "./safety";

function nowForUi() {
  return Date.now();
}
function useClock() {
  const [now, setNow] = useState(nowForUi);
  useEffect(() => {
    const interval = window.setInterval(() => setNow(nowForUi()), 30_000);
    return () => window.clearInterval(interval);
  }, []);
  return now;
}

function AppointmentCard({ item }: { item: Appointment }) {
  return (
    <Panel className="appointment-card" aria-label={`Appointment with ${item.doctorName}`}>
      <span className="list-item-icon">
        <CalendarDays size={21} aria-hidden="true" />
      </span>
      <div className="appointment-card-title">
        <h3>{item.doctorName}</h3>
        {item.specialty && <p className="muted">{item.specialty}</p>}
        <DateTimeLabel {...item} compact />
      </div>
      <StatusBadge status={item.status} />
      <Link
        href={`/patient/appointments/${encodeURIComponent(item.id)}`}
        prefetch={false}
        aria-label={`View details for ${item.doctorName}`}
        className="btn btn-ghost btn-md"
      >
        View details <ArrowRight size={16} aria-hidden="true" />
      </Link>
    </Panel>
  );
}

export function Appointments() {
  const { actor } = useSession();
  const [tab, setTab] = useState<"upcoming" | "history">("upcoming");
  const safety = useConversations();
  const list = useInfiniteQuery({
    queryKey: [actor.userId, "appointments", tab],
    queryFn: async ({ signal, pageParam }) => {
      const query = new URLSearchParams({ scope: tab });
      if (pageParam) query.set("cursor", pageParam);
      return appointmentListSchema.parse(await api(`/appointments?${query}`, { signal }));
    },
    initialPageParam: "",
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchInterval: 30_000,
  });
  const result = list.data?.pages.flatMap((page) => page.appointments) ?? [];
  const items = [...new Map(result.map((appointment) => [appointment.id, appointment])).values()];
  const rawRestriction = safety.isError ? undefined : safety.data?.safety.decision;
  const restriction = rawRestriction === "SAFE" && safety.rechecking ? undefined : rawRestriction;
  return (
    <div className="page-content appointments-page">
      <div className="page-intro page-intro-actions">
        <div>
          <p className="eyebrow">Your visits</p>
          <h1>My appointments</h1>
          <p className="muted">Review upcoming visits and your appointment history.</p>
        </div>
        {restriction === "SAFE" && (
          <Link className="btn btn-primary btn-md" href="/patient/chat" prefetch={false}>
            <CalendarDays size={18} aria-hidden="true" /> Book a visit
          </Link>
        )}
      </div>
      {restriction && restriction !== "SAFE" && <SchedulingRestriction decision={restriction} />}
      <div aria-label="Appointment list filters" className="segment" role="group">
        <Button variant="ghost" aria-pressed={tab === "upcoming"} onClick={() => setTab("upcoming")}>
          Upcoming
        </Button>
        <Button variant="ghost" aria-pressed={tab === "history"} onClick={() => setTab("history")}>
          History
        </Button>
      </div>
      {list.isPending ? (
        <LoadingState text="Loading your appointments…" skeleton />
      ) : list.isError && !list.isFetchNextPageError ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : items.length ? (
        <div className="stack">
          {items.map((item) => (
            <AppointmentCard item={item} key={item.id} />
          ))}
        </div>
      ) : (
        <EmptyState
          title={
            list.hasNextPage
              ? "No matching appointments on this page"
              : tab === "upcoming"
                ? "You have no upcoming appointments"
                : "No appointment history"
          }
        >
          {list.hasNextPage
            ? "Load more to check the rest of your appointments."
            : tab === "upcoming"
              ? "Confirmed visits will appear here."
              : "Past, completed, and canceled visits will appear here."}
        </EmptyState>
      )}
      {list.isFetchNextPageError && (
        <ErrorState error={list.error} title="Could not load additional appointments" />
      )}
      {list.hasNextPage && (
        <Button variant="outline" busy={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
          Load more
        </Button>
      )}
    </div>
  );
}

export function AppointmentDetail({ id }: { id: string }) {
  const { actor } = useSession();
  const clinic = useClinic();
  const safety = useConversations();
  const now = useClock();
  const appointment = useQuery({
    queryKey: [actor.userId, "appointment", id],
    queryFn: async ({ signal }) =>
      appointmentSchema.parse(await api(`/appointments/${encodeURIComponent(id)}`, { signal })),
  });
  const back = (
    <Link prefetch={false} className="back-link" href="/patient/appointments">
      <ArrowLeft size={17} aria-hidden="true" /> My appointments
    </Link>
  );
  if (appointment.isPending)
    return (
      <div className="page-content">
        {back}
        <LoadingState text="Loading appointment…" skeleton />
      </div>
    );
  if (appointment.isError) {
    const denied = appointment.error instanceof ApiError && [403, 404].includes(appointment.error.status);
    return (
      <div className="page-content">
        {back}
        <h1>Appointment unavailable</h1>
        <ErrorState
          error={appointment.error}
          title="We could not open this appointment"
          {...(!denied && { onRetry: () => void appointment.refetch() })}
        />
      </div>
    );
  }
  const item = appointment.data;
  const rawDecision = safety.isError ? undefined : safety.data?.safety.decision;
  const decision = rawDecision === "SAFE" && safety.rechecking ? undefined : rawDecision;
  const mutable = item.canModify === true && item.status === "CONFIRMED" && Date.parse(item.startAt) > now;
  const canAct = mutable && decision === "SAFE";
  return (
    <div className="page-content detail-page">
      {back}
      <div className="page-intro">
        <p className="eyebrow">Visit details</p>
        <h1>Appointment</h1>
        <p className="muted">Review your appointment and its current status.</p>
      </div>
      {decision && decision !== "SAFE" && <SchedulingRestriction decision={decision} />}
      {mutable && !decision && (
        <Alert tone="warning" title="Appointment changes are temporarily unavailable">
          The current scheduling status could not be verified. Your appointment record remains available.
        </Alert>
      )}
      <Panel className="stack detail-card">
        <div className="row row-between">
          <div className="row">
            <span className="list-item-icon">
              <UserRound size={20} aria-hidden="true" />
            </span>
            <div>
              <h2>{item.doctorName}</h2>
              {item.specialty && <p className="muted">{item.specialty}</p>}
            </div>
          </div>
          <StatusBadge status={item.status} />
        </div>
        <div className="detail-facts">
          <div>
            <CalendarClock size={20} aria-hidden="true" />
            <div>
              <h3>Date and time</h3>
              <DateTimeLabel {...item} />
            </div>
          </div>
          {clinic.data && !clinic.isError && (
            <div>
              <MapPin size={20} aria-hidden="true" />
              <div>
                <h3>{clinic.data.name}</h3>
                <p>{clinic.data.address || "Address not listed"}</p>
                <p>
                  <ContactLink phone={clinic.data.phone} />
                </p>
              </div>
            </div>
          )}
        </div>
        <div className="detail-reference">
          <span className="caption">Appointment reference</span>
          <code>{item.id}</code>
        </div>
        {canAct && (
          <div className="row detail-actions">
            <Link
              prefetch={false}
              className="btn btn-primary btn-md"
              href={`/patient/chat?appointment=${item.id}&intent=reschedule`}
            >
              Change time
            </Link>
            <Link
              prefetch={false}
              className="btn btn-outline btn-md"
              href={`/patient/chat?appointment=${item.id}&intent=cancel`}
            >
              Cancel appointment
            </Link>
          </div>
        )}
      </Panel>
      {clinic.data?.cancellationPolicy && !clinic.isError && (
        <Alert tone="info" title="Cancellation policy">
          {clinic.data.cancellationPolicy}
        </Alert>
      )}
    </div>
  );
}
