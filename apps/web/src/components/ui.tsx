import {
  AlertCircle,
  CalendarClock,
  CalendarDays,
  Check,
  CircleAlert,
  CircleHelp,
  Info,
  LoaderCircle,
  ShieldAlert,
  X,
} from "lucide-react";
import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode, Ref } from "react";
import { ApiError, humanError } from "../lib/api";
import { intervalText } from "../lib/types";

export function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <span className="brand">
      <span className="brand-mark" aria-hidden="true">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M7 3v4m10-4v4M3.5 9h17m-3.5 12h-10A3.5 3.5 0 0 1 3.5 17.5v-9A3.5 3.5 0 0 1 7 5h10a3.5 3.5 0 0 1 3.5 3.5v9A3.5 3.5 0 0 1 17 21Z" />
          <path d="M9.5 15h5m-2.5-2.5v5" />
        </svg>
      </span>
      {!compact && (
        <span className="brand-name">
          Smart<span>Clinic</span>
        </span>
      )}
    </span>
  );
}

type Variant = "primary" | "secondary" | "outline" | "ghost" | "danger" | "destructive";
export function Button({
  variant = "primary",
  size = "md",
  busy = false,
  children,
  className = "",
  ref,
  type = "button",
  disabled,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: Variant;
  size?: "sm" | "md" | "lg";
  busy?: boolean;
  ref?: Ref<HTMLButtonElement>;
}) {
  return (
    <button
      ref={ref}
      type={type}
      className={`btn btn-${variant} btn-${size} ${className}`}
      aria-busy={busy || undefined}
      disabled={disabled || busy}
      {...props}
    >
      {busy && <LoaderCircle aria-hidden="true" size={16} className="spinner" />}
      {children}
    </button>
  );
}

export function Panel({ className = "", ...props }: HTMLAttributes<HTMLElement>) {
  return <section className={`panel ${className}`} {...props} />;
}

export type Tone = "info" | "warning" | "error" | "emergency" | "success";
export function Alert({
  tone = "info",
  title,
  children,
  className = "",
  urgent,
  ...props
}: Omit<HTMLAttributes<HTMLElement>, "title"> & { tone?: Tone; title?: ReactNode; urgent?: boolean }) {
  const Icon =
    tone === "emergency"
      ? ShieldAlert
      : tone === "error"
        ? CircleAlert
        : tone === "warning"
          ? AlertCircle
          : tone === "success"
            ? Check
            : Info;
  return (
    <section
      className={`alert alert-${tone} ${className}`}
      role={(urgent ?? (tone === "emergency" || tone === "error")) ? "alert" : undefined}
      {...props}
    >
      <Icon className="alert-icon" size={21} aria-hidden="true" />
      <div>
        {title && <div className="alert-title">{title}</div>}
        {children && <div className="alert-body">{children}</div>}
      </div>
    </section>
  );
}

export function LoadingState({ text = "Loading…", skeleton = false }: { text?: string; skeleton?: boolean }) {
  return (
    <div className={skeleton ? "loading loading-skeleton" : "loading"} role="status" aria-busy="true">
      <LoaderCircle className="spinner" size={17} aria-hidden="true" />
      <span>{text}</span>
    </div>
  );
}

export function EmptyState({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <Panel className="empty-state">
      <span className="empty-icon">
        <CalendarDays size={23} aria-hidden="true" />
      </span>
      <h2>{title}</h2>
      {children && <div className="muted">{children}</div>}
      {action}
    </Panel>
  );
}

export function ErrorState({
  error,
  title = "Could not load this information",
  onRetry,
}: {
  error: unknown;
  title?: string;
  onRetry?: () => void;
}) {
  return (
    <Alert tone="error" title={title}>
      <p>{humanError(error)}</p>
      {error instanceof ApiError && error.requestId && (
        <p className="caption">Reference: {error.requestId}</p>
      )}
      {onRetry && (
        <Button variant="outline" size="sm" onClick={onRetry}>
          Retry
        </Button>
      )}
    </Alert>
  );
}

export function StatusBadge({ status }: { status?: string }) {
  const label =
    status === "CONFIRMED"
      ? "Confirmed"
      : status === "CANCELED"
        ? "Canceled"
        : status === "COMPLETED"
          ? "Completed"
          : status === "PENDING"
            ? "Pending"
            : status === "AVAILABLE"
              ? "Available"
              : status === "BLOCK"
                ? "Blocked"
                : status === "READY"
                  ? "Ready"
                  : status === "FAILED"
                    ? "Unavailable"
                    : "Not available";
  const Icon =
    status === "CONFIRMED" || status === "COMPLETED" || status === "READY"
      ? Check
      : status === "CANCELED"
        ? X
        : status === "PENDING" || status === "BLOCK"
          ? CalendarClock
          : CircleHelp;
  return (
    <span className={`badge badge-${status?.toLowerCase().replace(/[^a-z]/g, "") ?? "unknown"}`}>
      <Icon size={14} aria-hidden="true" />
      {label}
    </span>
  );
}

export function DateTimeLabel({
  startAt,
  endAt,
  timezone,
  compact = false,
}: {
  startAt: string;
  endAt: string;
  timezone: string;
  compact?: boolean;
}) {
  const value = intervalText(startAt, endAt, timezone);
  return (
    <div className={compact ? "datetime datetime-compact" : "datetime"}>
      <time dateTime={startAt}>{value.date}</time>
      <b>{value.time}</b>
      <span>{value.zone}</span>
    </div>
  );
}
