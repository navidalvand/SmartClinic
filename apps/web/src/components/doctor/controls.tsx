"use client";

import { useEffect, useId, useRef, useState, type PropsWithChildren, type ReactNode } from "react";
import { CircleAlert, LoaderCircle, WifiOff } from "lucide-react";
import { ApiError, api } from "../../lib/api";
import { conflictDetailsSchema } from "./contracts";
import { intervalLabel } from "./time";

export const doctorKeys = {
  calendar: (scope: string, from?: string, to?: string) =>
    from && to
      ? ([scope, "doctor", "calendar", from, to] as const)
      : ([scope, "doctor", "calendar"] as const),
  rules: (scope: string) => [scope, "doctor", "rules"] as const,
  appointment: (scope: string, id: string) => [scope, "doctor", "appointment", id] as const,
  summary: (scope: string, id: string) => [scope, "doctor", "summary", id] as const,
};

export function DoctorLoading({ label = "Loading schedule…" }: { label?: string }) {
  return (
    <div className="doctor-skeleton" role="status">
      <LoaderCircle aria-hidden size={18} />
      {label}
    </div>
  );
}

export function DoctorNotice({
  children,
  tone = "info",
  urgent = false,
}: PropsWithChildren<{
  tone?: "info" | "warning" | "error" | "success";
  urgent?: boolean;
}>) {
  return (
    <div className={`doctor-notice doctor-notice--${tone}`} role={urgent ? "alert" : "status"}>
      {tone === "error" || tone === "warning" ? <CircleAlert aria-hidden size={18} /> : null}
      <div>{children}</div>
    </div>
  );
}

export function ErrorPanel({
  summary,
  retry,
  error,
}: {
  summary: string;
  retry?: () => unknown;
  error?: unknown;
}) {
  const requestId = error instanceof ApiError ? error.requestId : undefined;
  return (
    <DoctorNotice tone="error" urgent>
      <p>{summary}</p>
      {retry ? (
        <button className="doctor-text-button" type="button" onClick={retry}>
          Try again
        </button>
      ) : null}
      {requestId && /^[a-zA-Z0-9._-]{1,80}$/.test(requestId) ? (
        <p className="doctor-support">Reference: {requestId}</p>
      ) : null}
    </DoctorNotice>
  );
}

export function useOnline() {
  const [online, setOnline] = useState(true);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    update();
    window.addEventListener("offline", update);
    window.addEventListener("online", update);
    return () => {
      window.removeEventListener("offline", update);
      window.removeEventListener("online", update);
    };
  }, []);
  return online;
}

export function OfflineNotice() {
  return (
    <DoctorNotice tone="warning">
      <p className="doctor-inline">
        <WifiOff aria-hidden size={18} /> You’re offline. Review current data once you reconnect.
      </p>
    </DoctorNotice>
  );
}

export function DoctorDialog({
  title,
  children,
  onCancel,
  busy = false,
  footer,
}: PropsWithChildren<{
  title: string;
  onCancel: () => void;
  busy?: boolean;
  footer?: ReactNode;
}>) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = dialogRef.current;
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog?.showModal();
    titleRef.current?.focus();
    return () => {
      dialog?.close();
      requestAnimationFrame(() => {
        if (document.querySelector("dialog[open]")) return;
        if (trigger.current && trigger.current.isConnected) trigger.current.focus({ preventScroll: true });
        else
          document.querySelector<HTMLElement>("[data-doctor-focus-fallback]")?.focus({ preventScroll: true });
      });
    };
  }, []);
  return (
    <dialog
      ref={dialogRef}
      className="doctor-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onCancel();
      }}
      aria-busy={busy || undefined}
    >
      <div className="doctor-dialog-inner">
        <h2 tabIndex={-1} ref={titleRef} id={titleId}>
          {title}
        </h2>
        {children}
        {footer ? <div className="doctor-form-actions">{footer}</div> : null}
      </div>
    </dialog>
  );
}

type Write = {
  path: string;
  method: "POST" | "PUT" | "PATCH" | "DELETE";
  body: unknown;
};
type PendingWrite = Write & { key: string };
export function useDoctorWrite<T>(parse: (raw: unknown) => T, apply: (committed: T) => void) {
  const pendingRef = useRef<PendingWrite | null>(null);
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const online = useOnline();
  async function send(operation: PendingWrite) {
    if (inFlight.current || !navigator.onLine) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const controller = new AbortController();
    const timerId = setTimeout(() => controller.abort(), 15000);
    try {
      const result = await api<unknown>(operation.path, {
        method: operation.method,
        body: operation.body,
        idempotencyKey: operation.key,
        signal: controller.signal,
      });
      const committed = parse(result);
      pendingRef.current = null;
      setUnknown(false);
      apply(committed);
    } catch (caught) {
      // A transport error, server failure or unparseable receipt can follow a
      // transaction commit. The same key and payload are the only retry path.
      if (caught instanceof ApiError && caught.status >= 400 && caught.status < 500) {
        setUnknown(false);
        setError(caught);
        pendingRef.current = null;
      } else {
        setUnknown(true);
      }
    } finally {
      clearTimeout(timerId);
      inFlight.current = false;
      setBusy(false);
    }
  }
  return {
    busy,
    unknown,
    error,
    online,
    clear: () => setError(null),
    submit: (write: Write) => {
      if (pendingRef.current || inFlight.current || !navigator.onLine) return;
      const operation = { ...write, key: crypto.randomUUID() };
      pendingRef.current = operation;
      void send(operation);
    },
    verify: () => {
      if (pendingRef.current) void send(pendingRef.current);
    },
  };
}

export function WriteFeedback({
  operation,
  zone,
  context,
  onReload,
}: {
  operation: Pick<ReturnType<typeof useDoctorWrite>, "busy" | "unknown" | "error" | "online" | "verify">;
  zone: string;
  context: "block" | "rules" | "complete";
  onReload?: () => void;
}) {
  if (operation.unknown)
    return (
      <DoctorNotice tone="warning" urgent>
        <p>We could not verify the outcome. Check the original request before trying another change.</p>
        <button
          className="doctor-text-button"
          type="button"
          onClick={operation.verify}
          disabled={operation.busy || !operation.online}
        >
          {operation.busy ? "Checking result…" : "Check result"}
        </button>
      </DoctorNotice>
    );
  if (!operation.error) return null;
  const { code, status, requestId } = operation.error;
  const possibleDetails = conflictDetailsSchema.safeParse(
    (operation.error as ApiError & { details?: unknown }).details,
  );
  const stale = code === "STALE_VERSION" || code === "STALE_REVISION" || code === "STALE_SCHEDULE";
  const message = stale
    ? "This record changed. Load the current version and review the change again."
    : code === "SLOT_CONFLICT" ||
        code === "SCHEDULE_CONFLICT" ||
        code === "RULES_CONFLICT" ||
        code === "BLOCK_CONFLICT"
      ? context === "rules"
        ? "This schedule would affect existing appointments. Adjust the hours and try again. No appointments changed."
        : "This time overlaps an existing appointment or time block. Choose another interval."
      : status === 401
        ? "Your session has ended. Sign in again to continue."
        : status === 403 || status === 404
          ? "This record is unavailable."
          : code === "PAST_APPOINTMENT" ||
              code === "NOT_ENDED" ||
              code === "APPOINTMENT_NOT_ENDED" ||
              code === "PAST_BLOCK" ||
              code === "PAST_SLOT"
            ? "This action is not available at the current time. Refresh the appointment or choose a future interval."
            : status === 400 || status === 422
              ? "These details weren’t accepted. Review the values and try again."
              : status === 429
                ? "There have been too many requests. Wait before trying again."
                : "This change could not be saved.";
  return (
    <DoctorNotice tone="error" urgent>
      <p>{message}</p>
      {possibleDetails.success && possibleDetails.data.conflicts.length > 0 ? (
        <ul className="doctor-conflicts">
          {possibleDetails.data.conflicts.map(({ startAt, endAt }, index) => (
            <li key={`${startAt}-${index}`}>
              {intervalLabel(startAt, endAt, zone)} · {zone}
            </li>
          ))}
        </ul>
      ) : null}
      {stale && onReload ? (
        <button className="doctor-text-button" type="button" onClick={onReload}>
          Load current version
        </button>
      ) : null}
      {requestId && /^[a-zA-Z0-9._-]{1,80}$/.test(requestId) ? (
        <p className="doctor-support">Reference: {requestId}</p>
      ) : null}
    </DoctorNotice>
  );
}

export function Heading({
  eyebrow,
  title,
  description,
  aside,
}: {
  eyebrow: string;
  title: string;
  description: string;
  aside?: ReactNode;
}) {
  return (
    <header className="doctor-heading">
      <div>
        <p className="doctor-eyebrow">{eyebrow}</p>
        <h1 tabIndex={-1} data-doctor-page-heading>
          {title}
        </h1>
        <p className="doctor-description">{description}</p>
      </div>
      {aside}
    </header>
  );
}
