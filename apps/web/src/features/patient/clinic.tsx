"use client";

import { CalendarClock, ChevronDown, Clock3, MapPin, Phone } from "lucide-react";
import { Alert, ErrorState, LoadingState, Panel } from "../../components/ui";
import { telephoneHref } from "../../lib/types";
import { useClinic, useFaq } from "./queries";

export function ContactLink({ phone }: { phone?: string | null }) {
  const href = telephoneHref(phone);
  return href ? <a href={href}>{phone}</a> : <span>{phone || "Contact details unavailable"}</span>;
}

export function ClinicInformation() {
  const clinic = useClinic();
  const faq = useFaq();
  return (
    <div className="page-content clinic-page">
      <div className="page-intro">
        <p className="eyebrow">Patient resources</p>
        <h1>Clinic information</h1>
        <p className="muted">Opening hours, contact details, and appointment policies.</p>
      </div>
      {clinic.isPending && <LoadingState text="Loading clinic details…" skeleton />}
      {clinic.isError && <ErrorState error={clinic.error} onRetry={() => void clinic.refetch()} />}
      {clinic.data && !clinic.isError && (
        <>
          <Panel className="clinic-identity stack">
            <h2>{clinic.data.name}</h2>
            <dl className="contact-grid">
              <div>
                <MapPin size={20} aria-hidden="true" />
                <div>
                  <dt>Address</dt>
                  <dd>{clinic.data.address || "Address not listed"}</dd>
                </div>
              </div>
              <div>
                <Clock3 size={20} aria-hidden="true" />
                <div>
                  <dt>Opening hours</dt>
                  <dd>
                    {clinic.data.openingHours || "Check with reception"}
                    <span className="caption">{clinic.data.timezone}</span>
                  </dd>
                </div>
              </div>
              <div>
                <Phone size={20} aria-hidden="true" />
                <div>
                  <dt>Reception</dt>
                  <dd>
                    <ContactLink phone={clinic.data.phone} />
                  </dd>
                </div>
              </div>
            </dl>
          </Panel>
          {clinic.data.cancellationPolicy && (
            <Alert
              tone="info"
              title={
                <span className="row">
                  <CalendarClock size={17} aria-hidden="true" /> Appointment policy
                </span>
              }
            >
              {clinic.data.cancellationPolicy}
            </Alert>
          )}
        </>
      )}
      <section className="stack" aria-labelledby="questions-title">
        <h2 id="questions-title">Frequently asked questions</h2>
        {faq.isPending ? (
          <LoadingState text="Loading clinic answers…" />
        ) : faq.isError ? (
          <ErrorState error={faq.error} onRetry={() => void faq.refetch()} />
        ) : faq.data.length === 0 ? (
          <p className="muted">No clinic answers are listed. Contact reception for help.</p>
        ) : (
          <div className="faq-list">
            {faq.data.map((entry) => (
              <details className="faq-item" key={entry.id}>
                <summary>
                  {entry.question}
                  <ChevronDown size={18} aria-hidden="true" />
                </summary>
                <p>{entry.answer}</p>
              </details>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
