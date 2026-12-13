"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  CalendarDays,
  ChevronDown,
  CircleHelp,
  LogOut,
  MessageSquare,
  Settings2,
  ShieldCheck,
} from "lucide-react";
import type { ReactNode } from "react";
import { useSession } from "../lib/session";
import { homePath, type Role } from "../lib/types";
import { Brand, Button } from "./ui";

const patientNav = [
  { href: "/patient/chat", label: "Assistant", icon: MessageSquare },
  { href: "/patient/appointments", label: "Appointments", icon: CalendarDays },
];
const doctorNav = [
  { href: "/doctor/calendar", label: "Calendar", icon: CalendarDays },
  { href: "/doctor/schedule", label: "Schedule", icon: Settings2 },
];

function initials(name: string) {
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => Array.from(part)[0] ?? "")
    .join("")
    .toUpperCase();
}

export function AppShell({ role, title, children }: { role: Role; title?: string; children: ReactNode }) {
  const pathname = usePathname();
  const { actor, signOut } = useSession();
  const isPatient = role === "PATIENT";
  const navigation = isPatient ? patientNav : doctorNav;
  const headerTitle =
    title ??
    (pathname === "/patient/clinic"
      ? "Clinic information"
      : (navigation.find((entry) => pathname.startsWith(entry.href))?.label ?? "Workspace"));
  const controls = (mobile = false) =>
    navigation.map(({ href, label, icon: Icon }) => {
      const active = pathname === href || pathname.startsWith(href + "/");
      return (
        <Link
          key={href}
          href={href}
          prefetch={false}
          aria-current={active ? "page" : undefined}
          className={mobile ? "mobile-nav-link" : "side-link"}
        >
          <Icon aria-hidden="true" size={19} />
          <span>{label}</span>
        </Link>
      );
    });
  return (
    <div className={`app-shell ${pathname === "/patient/chat" ? "app-shell-chat" : ""}`}>
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>
      <aside className="shell-sidebar">
        <Link href={homePath(role)} className="shell-brand" prefetch={false} aria-label="Smart Clinic home">
          <Brand />
        </Link>
        <div className="sidebar-content">
          <p className="eyebrow sidebar-label">Workspace</p>
          <nav className="side-nav" aria-label="Workspace">
            {controls()}
          </nav>
          {isPatient && <div id="chat-history-sidebar" className="sidebar-chat-slot" />}
        </div>
        <div className="sidebar-foot">
          <span className="sidebar-role">
            <ShieldCheck size={16} aria-hidden="true" />
            {isPatient ? "Patient workspace" : "Doctor workspace"}
          </span>
        </div>
      </aside>
      <header className="shell-header">
        <Link
          href={homePath(role)}
          className="shell-brand mobile-brand"
          prefetch={false}
          aria-label="Smart Clinic home"
        >
          <Brand />
        </Link>
        <div className="shell-title">
          <span>{headerTitle}</span>
        </div>
        <div className="shell-actions">
          {isPatient && (
            <Link
              href="/patient/clinic"
              prefetch={false}
              className="btn btn-ghost btn-sm clinic-link"
              aria-current={pathname === "/patient/clinic" ? "page" : undefined}
            >
              <CircleHelp size={18} aria-hidden="true" />
              <span>Clinic info</span>
            </Link>
          )}
          <details
            className="account-menu"
            onKeyDown={(event) => {
              if (event.key === "Escape" && event.currentTarget.open) {
                event.currentTarget.open = false;
                event.currentTarget.querySelector("summary")?.focus();
              }
            }}
          >
            <summary className="account-trigger">
              <span className="account-avatar" aria-hidden="true">
                {initials(actor.displayName)}
              </span>
              <span className="sr-only">Account</span>
              <span className="account-name" aria-hidden="true">
                {actor.displayName}
              </span>
              <ChevronDown size={14} aria-hidden="true" />
            </summary>
            <div className="account-content">
              <strong>{actor.displayName}</strong>
              <p>{isPatient ? "Patient account" : "Doctor account"}</p>
              <Button variant="ghost" onClick={signOut}>
                <LogOut size={16} aria-hidden="true" /> Sign out
              </Button>
            </div>
          </details>
        </div>
      </header>
      <main id="main-content" className="app-main" tabIndex={-1}>
        {children}
      </main>
      <nav className="mobile-nav" aria-label="Workspace">
        {controls(true)}
      </nav>
    </div>
  );
}
