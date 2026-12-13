"use client";

import { useState } from "react";
import { InfoDialog } from "../components/dialog";
import { Alert, Brand, Button, EmptyState, LoadingState, Panel, StatusBadge } from "../components/ui";
import { ActionReview, BookingReceipt, ChoiceCards, type ReviewState } from "../features/patient/cards";
import type { Proposal } from "../features/patient/contracts";
import { SchedulingRestriction } from "../features/patient/safety";
import type { Appointment } from "../lib/types";

const visit = {
  id: "98feaf66-69ff-4321-92be-8b85909abc43",
  doctorId: "4bf00a58-f8cf-4785-b55d-1eaed0aacd4e",
  doctorName: "Dr. Rowan Longlastname, General Practice",
  specialty: "General practice",
  startAt: "2027-01-13T10:00:00Z",
  endAt: "2027-01-13T10:30:00Z",
  timezone: "Asia/Tehran",
  status: "CONFIRMED",
  version: 1,
} satisfies Appointment;
const proposal = {
  ...visit,
  type: "CONFIRM_ACTION",
  kind: "RESCHEDULE",
  actionId: "a7dcc6a9-9b82-4257-89bb-47dfd1774150",
  expiresAt: "2027-01-12T10:30:00Z",
  previous: { ...visit, startAt: "2027-01-11T09:00:00Z", endAt: "2027-01-11T09:30:00Z" },
} satisfies Proposal;
const rejected: ReviewState = {
  type: "rejected",
  action: proposal,
  message: "That time is no longer available. Your original appointment has not changed.",
};

export function Gallery() {
  const [picked, setPicked] = useState("No sample option selected.");
  const doNothing = () => setPicked("No network action. This gallery uses synthetic stories only.");
  return (
    <main className="page-content design-gallery">
      <Brand />
      <div className="page-intro">
        <p className="eyebrow">Development only</p>
        <h1>Component gallery</h1>
        <p className="muted">Synthetic fixtures. This page does not load or edit any clinic records.</p>
      </div>
      <section className="stack">
        <h2>Controls and feedback</h2>
        <Panel className="stack">
          <label className="field" htmlFor="sample-name">
            <span className="field-label">Example field</span>
            <input id="sample-name" className="input" placeholder="Synthetic input" />
          </label>
          <div className="row">
            <Button>Primary</Button>
            <Button variant="secondary">Secondary</Button>
            <Button variant="outline" disabled>
              Disabled
            </Button>
            <Button variant="danger">Destructive</Button>
          </div>
          <div className="row">
            <StatusBadge status="CONFIRMED" />
            <StatusBadge status="CANCELED" />
            <StatusBadge status="PENDING" />
          </div>
          <div>
            <InfoDialog
              title="Fixture dialog"
              trigger="Open dialog"
              description="Test Tab, Shift+Tab, Escape, and restored focus."
            />
          </div>
        </Panel>
        <LoadingState text="Preparing sample content…" skeleton />
        <EmptyState title="No appointments">Confirmed visits appear here.</EmptyState>
        <Alert tone="error" title="Unavailable example">
          This error is a component story.
        </Alert>
      </section>
      <section className="stack">
        <h2>Appointment selection and review</h2>
        <ChoiceCards
          ui={{
            type: "SLOT_OPTIONS",
            slots: [{ ...visit, optionId: "2a31bca3-ee42-4adb-89ba-94b6eddd6363" }],
          }}
          selecting={false}
          onSelect={(_id, label) => setPicked(label)}
        />
        <p className="caption" role="status">
          {picked}
        </p>
        <ActionReview
          action={proposal}
          state={{ type: "idle" }}
          available
          disabled={false}
          expired={false}
          confirm={doNothing}
          dismiss={doNothing}
          reconcile={doNothing}
        />
        <ActionReview
          action={proposal}
          state={{ type: "idle" }}
          available={false}
          disabled
          expired
          confirm={doNothing}
          dismiss={doNothing}
          reconcile={doNothing}
        />
        <ActionReview
          action={proposal}
          state={{ type: "unknown", action: proposal, key: "synthetic-only" }}
          available={false}
          disabled
          expired={false}
          confirm={doNothing}
          dismiss={doNothing}
          reconcile={doNothing}
        />
        <ActionReview
          action={proposal}
          state={rejected}
          available={false}
          disabled
          expired={false}
          confirm={doNothing}
          dismiss={doNothing}
          reconcile={doNothing}
        />
        <BookingReceipt appointment={visit} kind="BOOK" historical />
      </section>
      <section className="stack">
        <h2>Safety</h2>
        <SchedulingRestriction decision="EMERGENCY" history />
        <SchedulingRestriction decision="UNCERTAIN" history />
      </section>
    </main>
  );
}
