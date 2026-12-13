"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { api, ApiError, invalidSessionEvent } from "./api";
import { actorSchema, homePath, type Actor } from "./types";
import { Alert, Brand, Button, LoadingState } from "../components/ui";

const SessionContext = createContext<{
  actor: Actor;
  signOut: () => void;
} | null>(null);

export function useSession() {
  const value = useContext(SessionContext);
  if (!value) throw new Error("Missing Smart Clinic session scope");
  return value;
}

const channelName = "smartclinic-session-v1";
export function announceSessionChange() {
  if (typeof BroadcastChannel !== "undefined") {
    const channel = new BroadcastChannel(channelName);
    channel.postMessage("changed");
    channel.close();
  }
}

function createPrivateClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 15_000,
        gcTime: 120_000,
        refetchOnWindowFocus: true,
        retry: (count, error) =>
          count === 0 && (!(error instanceof ApiError) || error.status === 0 || error.status >= 500),
      },
      mutations: { retry: false },
    },
  });
}

export function SessionScope({ actor, children }: { actor: Actor; children: ReactNode }) {
  const [query] = useState(createPrivateClient);
  const [view, setView] = useState<
    "ready" | "checking" | "logout-pending" | "logout-failed" | "check-failed"
  >("ready");
  const running = useRef<AbortController | null>(null);
  const disposing = useRef(false);

  const clearPrivate = useCallback(() => {
    void query.cancelQueries();
    query.clear();
  }, [query]);

  const leave = useCallback(
    (path: string) => {
      disposing.current = true;
      running.current?.abort();
      document.documentElement.dataset.sessionHidden = "true";
      clearPrivate();
      window.location.replace(path);
    },
    [clearPrivate],
  );

  const revalidate = useCallback(
    async (conceal = false) => {
      if (disposing.current) return;
      if (conceal) {
        // Remove the previous scope rather than retaining DOM with protected content.
        setView("checking");
        document.documentElement.dataset.sessionHidden = "true";
        clearPrivate();
      }
      running.current?.abort();
      const controller = new AbortController();
      running.current = controller;
      try {
        const current = actorSchema.parse(await api("/auth/me", { signal: controller.signal }));
        if (controller.signal.aborted || disposing.current) return;
        if (
          current.userId !== actor.userId ||
          current.role !== actor.role ||
          current.doctorId !== actor.doctorId
        ) {
          leave(homePath(current.role));
          return;
        }
        delete document.documentElement.dataset.sessionHidden;
        setView("ready");
      } catch (error) {
        if (controller.signal.aborted || disposing.current) return;
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          leave("/login");
        } else {
          document.documentElement.dataset.sessionHidden = "true";
          clearPrivate();
          setView("check-failed");
        }
      }
    },
    [actor.userId, actor.role, actor.doctorId, clearPrivate, leave],
  );

  useEffect(() => {
    const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(channelName) : null;
    const expired = () => {
      if (!disposing.current) {
        announceSessionChange();
        leave("/login");
      }
    };
    const externalChange = (event: MessageEvent<unknown>) => {
      if (event.data === "changed") void revalidate(true);
    };
    const showing = (event: PageTransitionEvent) => {
      if (event.persisted) void revalidate(true);
    };
    const hiding = (event: PageTransitionEvent) => {
      if (event.persisted) document.documentElement.dataset.sessionHidden = "true";
    };
    const visible = () => {
      if (document.visibilityState === "visible") void revalidate();
    };
    channel?.addEventListener("message", externalChange);
    window.addEventListener(invalidSessionEvent, expired);
    window.addEventListener("pageshow", showing);
    window.addEventListener("pagehide", hiding);
    document.addEventListener("visibilitychange", visible);
    return () => {
      channel?.close();
      window.removeEventListener(invalidSessionEvent, expired);
      window.removeEventListener("pageshow", showing);
      window.removeEventListener("pagehide", hiding);
      document.removeEventListener("visibilitychange", visible);
      running.current?.abort();
    };
  }, [leave, revalidate]);

  const signOut = async () => {
    if (view === "logout-pending") return;
    disposing.current = true;
    running.current?.abort();
    document.documentElement.dataset.sessionHidden = "true";
    setView("logout-pending");
    clearPrivate();
    try {
      await api("/auth/logout", { method: "POST", body: {} });
      announceSessionChange();
      leave("/login");
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        announceSessionChange();
        leave("/login");
      } else {
        setView("logout-failed");
      }
    }
  };

  if (view !== "ready") {
    return (
      <main className="neutral-shell">
        <Brand />
        {view === "logout-failed" ? (
          <>
            <Alert tone="warning" title="Sign-out not verified">
              Private information is hidden. Reconnect and verify sign-out before leaving this device.
            </Alert>
            <Button onClick={() => void signOut()}>Retry sign out</Button>
          </>
        ) : view === "check-failed" ? (
          <>
            <Alert tone="warning" title="Session could not be checked">
              Private information is hidden until the service is available.
            </Alert>
            <Button onClick={() => void revalidate(true)}>Check session</Button>
          </>
        ) : (
          <LoadingState text={view === "logout-pending" ? "Signing out…" : "Checking your session…"} />
        )}
      </main>
    );
  }

  return (
    <SessionContext.Provider value={{ actor, signOut: () => void signOut() }}>
      <QueryClientProvider client={query}>
        <div className="private-scope">{children}</div>
      </QueryClientProvider>
    </SessionContext.Provider>
  );
}
