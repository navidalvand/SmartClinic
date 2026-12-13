"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { ArrowRight, CalendarCheck, CalendarDays, Eye, EyeOff, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { Alert, Brand, Button } from "../../components/ui";
import { api, ApiError, humanError } from "../../lib/api";
import { announceSessionChange } from "../../lib/session";
import { actorSchema, homePath } from "../../lib/types";

const loginForm = z.object({
  displayName: z.string(),
  email: z
    .string()
    .email("Enter a valid email address.")
    .max(254, "Use an email address under 254 characters."),
  password: z.string().min(1, "Enter your password.").max(128, "Use a password of up to 128 characters."),
});
const registerForm = loginForm.extend({
  displayName: z.string().trim().min(1, "Enter your name.").max(100, "Use a name of up to 100 characters."),
  password: z
    .string()
    .min(12, "Use at least 12 characters.")
    .max(128, "Use a password of up to 128 characters."),
});
type AuthValues = z.input<typeof loginForm>;

const PathArt = () => (
  <div className="auth-illustration" aria-hidden="true">
    <span className="auth-art-caption">
      <CalendarDays size={16} /> THE SMART CLINIC WORKSPACE
    </span>
    <div className="auth-calendar-art">
      <div className="auth-art-calendar-heading">
        <span />
        <span />
      </div>
      <div className="auth-art-calendar-grid">
        {Array.from({ length: 28 }, (_, i) => (
          <span className={i === 17 ? "accented" : i === 9 || i === 13 || i === 23 ? "soft" : ""} key={i}>
            {i === 17 ? <CalendarCheck size={21} /> : null}
          </span>
        ))}
      </div>
      <span className="auth-art-float auth-float-left">
        <ShieldCheck size={24} />
      </span>
      <span className="auth-art-float auth-float-right">
        <CalendarCheck size={24} />
      </span>
    </div>
    <h2>
      Make time
      <br />
      for better care.
    </h2>
    <p>A simpler way to manage clinic appointments.</p>
  </div>
);

export function AuthScreen({ registration }: { registration: boolean }) {
  const [ready, setReady] = useState(false);
  const [visible, setVisible] = useState(false);
  const [failed, setFailed] = useState<string>();
  const errorRef = useRef<HTMLDivElement>(null);
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<AuthValues>({
    resolver: zodResolver(registration ? registerForm : loginForm),
    defaultValues: { displayName: "", email: "", password: "" },
    mode: "onSubmit",
    reValidateMode: "onBlur",
  });
  useEffect(() => setReady(true), []);
  useEffect(() => {
    if (failed) errorRef.current?.focus();
  }, [failed]);

  async function submit(values: AuthValues) {
    setFailed(undefined);
    try {
      const body = registration
        ? { email: values.email, password: values.password, displayName: values.displayName }
        : { email: values.email, password: values.password };
      const actor = actorSchema.parse(
        await api(registration ? "/auth/register" : "/auth/login", { method: "POST", body }),
      );
      announceSessionChange();
      // A hard navigation prevents previous-identity RSC or query caches from surviving login.
      window.location.replace(homePath(actor.role));
    } catch (error) {
      if (registration && error instanceof ApiError && error.status === 409) {
        setFailed("This account could not be created. If you already have an account, sign in instead.");
      } else {
        setFailed(humanError(error));
      }
    }
  }

  return (
    <main className="auth-page">
      <div className="auth-work">
        <div className="auth-brand">
          <Brand />
          <span>Appointment workspace</span>
        </div>
        <div className="auth-form-wrap">
          <div className="auth-card">
            <p className="eyebrow">{registration ? "Patient registration" : "Your clinic workspace"}</p>
            <h1>{registration ? "Create a patient account" : "Welcome back"}</h1>
            <p className="muted auth-description">
              {registration
                ? "Create an account to find and manage appointments."
                : "Sign in to manage clinic appointments."}
            </p>
            <div className="auth-error" ref={errorRef} tabIndex={-1}>
              {failed && (
                <Alert tone="error" title={registration ? "Could not create account" : "Could not sign in"}>
                  {failed}
                </Alert>
              )}
            </div>
            <form
              method="post"
              onSubmit={handleSubmit(submit)}
              className="auth-form"
              noValidate
              aria-busy={isSubmitting || undefined}
            >
              {registration && (
                <div className="field">
                  <label htmlFor="display-name">Name</label>
                  <input
                    id="display-name"
                    className="input"
                    autoComplete="name"
                    maxLength={100}
                    aria-invalid={Boolean(errors.displayName)}
                    aria-describedby={errors.displayName ? "name-error" : undefined}
                    {...register("displayName")}
                  />
                  {errors.displayName && (
                    <span className="field-error" id="name-error">
                      {errors.displayName.message}
                    </span>
                  )}
                </div>
              )}
              <div className="field">
                <label htmlFor="email">Email</label>
                <input
                  id="email"
                  type="email"
                  className="input"
                  autoComplete="email"
                  autoCapitalize="none"
                  spellCheck={false}
                  maxLength={254}
                  aria-invalid={Boolean(errors.email)}
                  aria-describedby={errors.email ? "email-error" : undefined}
                  {...register("email")}
                />
                {errors.email && (
                  <span className="field-error" id="email-error">
                    {errors.email.message}
                  </span>
                )}
              </div>
              <div className="field">
                <label htmlFor="password">Password</label>
                <div className="password-field">
                  <input
                    id="password"
                    type={visible ? "text" : "password"}
                    className="input"
                    maxLength={128}
                    autoComplete={registration ? "new-password" : "current-password"}
                    autoCapitalize="none"
                    spellCheck={false}
                    aria-invalid={Boolean(errors.password)}
                    aria-describedby={
                      errors.password ? "password-error" : registration ? "password-hint" : undefined
                    }
                    {...register("password")}
                  />
                  <Button
                    variant="ghost"
                    className="password-toggle"
                    aria-label={visible ? "Hide password" : "Show password"}
                    aria-controls="password"
                    onClick={() => setVisible((value) => !value)}
                  >
                    {visible ? <EyeOff size={20} aria-hidden="true" /> : <Eye size={20} aria-hidden="true" />}
                  </Button>
                </div>
                {errors.password ? (
                  <span className="field-error" id="password-error">
                    {errors.password.message}
                  </span>
                ) : (
                  registration && (
                    <span id="password-hint" className="caption">
                      At least 12 characters.
                    </span>
                  )
                )}
              </div>
              {registration && (
                <p className="auth-privacy">
                  <ShieldCheck size={17} aria-hidden="true" />
                  Your account is used for scheduling. Keep medical details out unless they are relevant to
                  the visit. This assessment demo is for synthetic data only.
                </p>
              )}
              <Button type="submit" size="lg" disabled={!ready} busy={isSubmitting}>
                {isSubmitting
                  ? registration
                    ? "Creating account…"
                    : "Signing in…"
                  : registration
                    ? "Create patient account"
                    : "Sign in"}
                {!isSubmitting && <ArrowRight size={17} aria-hidden="true" />}
              </Button>
            </form>
            <p className="auth-switch">
              {registration ? "Already have an account?" : "New patient?"}{" "}
              <Link href={registration ? "/login" : "/register"} prefetch={false}>
                {registration ? "Sign in" : "Create a patient account"}
              </Link>
            </p>
          </div>
        </div>
        <footer className="auth-footer">
          <ShieldCheck size={16} aria-hidden="true" /> Scheduling only. This service does not provide medical
          advice.
        </footer>
      </div>
      <PathArt />
    </main>
  );
}
