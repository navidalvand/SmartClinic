"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowRight,
  CalendarDays,
  CalendarRange,
  ChevronDown,
  CircleHelp,
  History,
  MessageSquare,
  Plus,
  Send,
  ShieldCheck,
  WifiOff,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { type z } from "zod";
import { Alert, Brand, Button, DateTimeLabel, ErrorState, LoadingState, Panel } from "../../components/ui";
import { api, ApiError, attemptIsUnknown, humanError } from "../../lib/api";
import { useSession } from "../../lib/session";
import { appointmentSchema, type Appointment } from "../../lib/types";
import { ActionReview, BookingReceipt, ChoiceCards, type ReviewState } from "./cards";
import {
  actionStatusSchema,
  confirmSchema,
  dismissSchema,
  messagesSchema,
  newConversationSchema,
  readUi,
  turnSchema,
  type Proposal,
  type Safety,
} from "./contracts";
import { patientChannelName, useClinic, useConversations } from "./queries";
import { SchedulingRestriction } from "./safety";

type Entry = { id: string; createdAt: string; updatedAt: string };
type RouteIntent = { appointmentId: string; kind: "cancel" | "reschedule" };
type SendRequest =
  | { type: "text"; id: string; label: string; text: string }
  | { type: "option"; id: string; label: string; optionId: string };
type Outgoing =
  | { type: "sending"; request: SendRequest; started: number }
  | { type: "failed"; request: SendRequest; message: string; canEdit: boolean };
type LastTurn = { id: string; result: z.infer<typeof turnSchema>; request: SendRequest };
type Messages = z.infer<typeof messagesSchema>;
const maxMessage = 4000;

function localStateChanged() {
  if (typeof BroadcastChannel !== "undefined") {
    const channel = new BroadcastChannel(patientChannelName);
    channel.postMessage("changed");
    channel.close();
  }
}

function HistoryChoices({
  entries,
  current,
  onChoose,
  onNew,
  disabled,
}: {
  entries: Entry[];
  current: string | null;
  onChoose: (id: string) => void;
  onNew: () => void;
  disabled: boolean;
}) {
  const content = (
    <>
      <Button className="new-chat" variant="outline" onClick={onNew} disabled={disabled}>
        <Plus size={18} aria-hidden="true" /> New conversation
      </Button>
      <p className="eyebrow chat-history-label">Recent conversations</p>
      {entries.length === 0 && <p className="caption history-empty">Your conversations will appear here.</p>}
      <ul className="history-list">
        {entries.map((entry, index) => {
          const label = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "UTC" }).format(
            new Date(entry.createdAt),
          );
          return (
            <li key={entry.id}>
              <Button
                className="history-link"
                variant="ghost"
                aria-current={current === entry.id ? "true" : undefined}
                disabled={disabled || current === entry.id}
                onClick={() => onChoose(entry.id)}
              >
                <MessageSquare size={16} aria-hidden="true" />
                <span>
                  <b>Conversation {entries.length - index}</b>
                  <small>{label}</small>
                </span>
              </Button>
            </li>
          );
        })}
      </ul>
    </>
  );
  const [sidebar, setSidebar] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setSidebar(document.getElementById("chat-history-sidebar"));
  }, []);
  return (
    <>
      {sidebar && createPortal(content, sidebar)}
      <details className="mobile-history">
        <summary>
          <History size={17} aria-hidden="true" /> Conversations <ChevronDown size={16} aria-hidden="true" />
        </summary>
        <div className="mobile-history-content">{content}</div>
      </details>
    </>
  );
}

function StarterActions({
  onSend,
  disabled,
}: {
  onSend: (request: string, label?: string) => void;
  disabled: boolean;
}) {
  const ideas = [
    {
      title: "Book an appointment",
      prompt: "Book an appointment",
      icon: CalendarDays,
      subtitle: "Find a clinician and an available time.",
    },
    {
      title: "Change an appointment",
      prompt: "Change an appointment",
      icon: CalendarRange,
      subtitle: "Review or change an upcoming visit.",
    },
    {
      title: "Clinic information",
      prompt: "What are the clinic hours?",
      icon: CircleHelp,
      subtitle: "Ask about hours, location, or policies.",
    },
  ];
  return (
    <div className="starter-grid" aria-label="Suggested requests">
      {ideas.map(({ title, prompt, icon: Icon, subtitle }) => (
        <button
          key={title}
          type="button"
          className="starter"
          disabled={disabled}
          onClick={() => onSend(prompt)}
        >
          <span className="starter-icon">
            <Icon size={20} aria-hidden="true" />
          </span>
          <strong>{title}</strong>
          <span>{subtitle}</span>
          <ArrowRight size={16} aria-hidden="true" className="starter-arrow" />
        </button>
      ))}
    </div>
  );
}

function Bubble({
  by,
  text,
  time,
  pending,
  failure,
}: {
  by: "USER" | "ASSISTANT";
  text: string;
  time?: string;
  pending?: boolean;
  failure?: boolean;
}) {
  return (
    <article
      className={`bubble bubble-${by === "USER" ? "you" : "assistant"}${pending ? " bubble-pending" : ""}`}
    >
      <div className="bubble-by">
        {by === "ASSISTANT" && (
          <span className="bubble-mark">
            <Brand compact />
          </span>
        )}
        <strong>{by === "USER" ? "You" : "Appointment assistant"}</strong>
        {time && <span>{time}</span>}
        {pending && <span>Sending</span>}
        {failure && <span>Delivery not verified</span>}
      </div>
      <p>{text}</p>
    </article>
  );
}

export function ChatWorkspace({
  initialConversation,
  intent,
}: {
  initialConversation?: string;
  intent?: RouteIntent;
}) {
  const { actor } = useSession();
  const client = useQueryClient();
  const clinic = useClinic();
  const conversations = useConversations();
  const [current, setCurrent] = useState<string | null>(initialConversation ?? null);
  const [showIntent, setShowIntent] = useState(Boolean(intent));
  const [draft, setDraft] = useState("");
  const [outgoing, setOutgoing] = useState<Outgoing | null>(null);
  const [lastTurn, setLastTurn] = useState<LastTurn | null>(null);
  const [review, setReview] = useState<ReviewState>({ type: "idle" });
  const [latchedReferral, setLatchedReferral] = useState<string | null>(null);
  const [clock, setClock] = useState(() => Date.now());
  const [online, setOnline] = useState(true);
  const [crossTabCheck, setCrossTabCheck] = useState(false);
  const [hasNew, setHasNew] = useState(false);
  const timeline = useRef<HTMLDivElement>(null);
  const referee = useRef<HTMLDivElement>(null);
  const compose = useRef<HTMLTextAreaElement>(null);
  const nearBottom = useRef(true);
  const busy = useRef(false);
  const mounted = useRef(true);
  const latestConversationId = useRef(initialConversation ?? null);
  const [announcement, setAnnouncement] = useState("");
  const actionSpotlight = useRef<HTMLDivElement>(null);
  const nextReviewFocus = useRef(false);

  const fetchMessages = useCallback(
    async (id: string, signal?: AbortSignal): Promise<Messages> =>
      messagesSchema.parse(await api(`/conversations/${id}/messages`, signal ? { signal } : {})),
    [],
  );
  const messages = useQuery({
    queryKey: [actor.userId, "messages", current],
    queryFn: ({ signal }) => {
      if (!current) throw new Error("No conversation selected");
      return fetchMessages(current, signal);
    },
    enabled: Boolean(current),
    staleTime: 0,
    refetchOnWindowFocus: "always",
    refetchInterval: 15_000,
  });
  const selectedAppointment = useQuery({
    queryKey: [actor.userId, "appointment", intent?.appointmentId],
    queryFn: async ({ signal }) =>
      appointmentSchema.parse(await api(`/appointments/${intent?.appointmentId ?? ""}`, { signal })),
    enabled: showIntent && Boolean(intent),
  });

  const listDecision = conversations.isError ? undefined : conversations.data?.safety.decision;
  const messageDecision = messages.isError ? undefined : messages.data?.safety.decision;
  const hiddenTimeline =
    messages.isError && messages.error instanceof ApiError && [401, 403, 404].includes(messages.error.status);
  const timelineFromServer = !hiddenTimeline ? (messages.data?.messages ?? []) : [];
  const matchingMessage =
    lastTurn?.id === current
      ? timelineFromServer.findIndex((message) => message.clientMessageId === lastTurn.request.id)
      : -1;
  const serverHasReply =
    matchingMessage >= 0 && timelineFromServer[matchingMessage + 1]?.role === "ASSISTANT";
  const localTurn = lastTurn?.id === current && !serverHasReply ? lastTurn.result : null;
  const timezone = clinic.data?.timezone ?? "UTC";
  const dayFormat = useMemo(
    () => new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: timezone }),
    [timezone],
  );
  const clockFormat = useMemo(
    () =>
      new Intl.DateTimeFormat("en-GB", {
        timeZone: timezone,
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }),
    [timezone],
  );
  const localUi = localTurn ? readUi(localTurn.ui) : null;
  const emergencyText =
    (localUi?.type === "EMERGENCY_REFERRAL"
      ? (localUi.referral?.text ?? localTurn?.assistant.text)
      : undefined) ??
    (messages.data?.safety.decision === "EMERGENCY" ? messages.data.safety.text : undefined) ??
    conversations.data?.safety.text;
  const knownEmergency =
    latchedReferral !== null ||
    listDecision === "EMERGENCY" ||
    messageDecision === "EMERGENCY" ||
    localTurn?.safety.decision === "EMERGENCY" ||
    localUi?.type === "EMERGENCY_REFERRAL";
  const fallbackText =
    localUi?.type === "SAFETY_FALLBACK" ? (localUi.referral?.text ?? localTurn?.assistant.text) : undefined;
  const decision: Safety | undefined = knownEmergency
    ? "EMERGENCY"
    : localTurn?.safety.decision === "UNCERTAIN" ||
        localUi?.type === "SAFETY_FALLBACK" ||
        listDecision === "UNCERTAIN" ||
        messageDecision === "UNCERTAIN"
      ? "UNCERTAIN"
      : listDecision === "SAFE" &&
          (current === null || messageDecision === "SAFE" || localTurn?.safety.decision === "SAFE")
        ? "SAFE"
        : undefined;
  const uiPending =
    outgoing?.type === "sending" || review.type === "confirming" || review.type === "checking";
  const unresolvedReview =
    review.type === "unknown" || review.type === "checking" || review.type === "confirming";
  const canSend = online && !knownEmergency && !uiPending && !unresolvedReview && !outgoing && !crossTabCheck;
  const routine =
    decision === "SAFE" &&
    online &&
    !crossTabCheck &&
    !conversations.rechecking &&
    !outgoing &&
    !messages.isError &&
    !conversations.isError;
  const mode = messages.data?.providerMode ?? conversations.data?.providerMode;
  const serverAction = !hiddenTimeline ? messages.data?.latestAction : undefined;
  const priorReceipt =
    serverAction?.status === "CONSUMED" && serverAction.appointment && serverAction.kind
      ? { appointment: serverAction.appointment, kind: serverAction.kind }
      : null;

  useEffect(() => {
    mounted.current = true;
    const connection = () => setOnline(navigator.onLine);
    connection();
    window.addEventListener("online", connection);
    window.addEventListener("offline", connection);
    const interval = window.setInterval(() => setClock(Date.now()), 5000);
    const viewport = window.visualViewport;
    const adjust = () => {
      if (viewport && Math.abs(viewport.scale - 1) < 0.02) {
        document.documentElement.style.setProperty(
          "--chat-visual-height",
          `${Math.round(viewport.height)}px`,
        );
      } else {
        document.documentElement.style.removeProperty("--chat-visual-height");
      }
    };
    adjust();
    viewport?.addEventListener("resize", adjust);
    return () => {
      mounted.current = false;
      window.removeEventListener("online", connection);
      window.removeEventListener("offline", connection);
      window.clearInterval(interval);
      viewport?.removeEventListener("resize", adjust);
      document.documentElement.style.removeProperty("--chat-visual-height");
      document.documentElement.removeAttribute("data-chat-compact");
    };
  }, []);

  useEffect(() => {
    const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(patientChannelName) : null;
    const listener = (ev: MessageEvent<unknown>) => {
      if (ev.data !== "changed") return;
      setCrossTabCheck(true);
      void Promise.all([client.invalidateQueries({ queryKey: [actor.userId, "messages"] })]).finally(() => {
        if (mounted.current) setCrossTabCheck(false);
      });
    };
    channel?.addEventListener("message", listener);
    return () => channel?.close();
  }, [actor.userId, client]);

  useEffect(() => {
    if (!knownEmergency || latchedReferral !== null) return;
    setLatchedReferral(emergencyText ?? "");
    setDraft("");
    referee.current?.scrollIntoView({ block: "nearest", behavior: "instant" });
  }, [knownEmergency, latchedReferral, emergencyText]);

  useEffect(() => {
    const view = timeline.current;
    if (!view) return;
    if (nearBottom.current) {
      view.scrollTop = view.scrollHeight;
      setHasNew(false);
    } else {
      setHasNew(true);
    }
  }, [current, timelineFromServer.length, outgoing?.type, localTurn?.turnId, review.type]);

  useEffect(() => {
    if (compose.current) {
      compose.current.style.height = "auto";
      compose.current.style.height = Math.min(130, Math.max(43, compose.current.scrollHeight)) + "px";
    }
  }, [draft]);

  function updateUrl(id: string | null, preserveIntent = false) {
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("conversation", id);
    else url.searchParams.delete("conversation");
    if (!preserveIntent) {
      url.searchParams.delete("appointment");
      url.searchParams.delete("intent");
    }
    window.history.replaceState(null, "", url.pathname + url.search);
  }
  function chooseChat(id: string | null) {
    if (busy.current || outgoing || unresolvedReview) return;
    latestConversationId.current = id;
    setCurrent(id);
    setDraft("");
    setShowIntent(false);
    setLastTurn(null);
    setReview({ type: "idle" });
    setAnnouncement("");
    nearBottom.current = true;
    updateUrl(id);
    const mobileDetails = document.querySelector<HTMLDetailsElement>(".mobile-history");
    if (mobileDetails?.open) {
      mobileDetails.open = false;
      mobileDetails.querySelector("summary")?.focus();
    }
  }

  async function refresh(id: string) {
    await Promise.allSettled([
      client.invalidateQueries({ queryKey: [actor.userId, "conversations"] }),
      client.fetchQuery({
        queryKey: [actor.userId, "messages", id],
        queryFn: ({ signal }) => fetchMessages(id, signal),
        staleTime: 0,
      }),
    ]);
    const result = client.getQueryState([actor.userId, "messages", id]);
    return result?.status === "success" && !result.error;
  }

  function say(text: string, label = text) {
    if (!text.trim() || text.length > maxMessage || !canSend || busy.current) return;
    setDraft("");
    void send({ type: "text", id: crypto.randomUUID(), text: text.trim(), label });
  }

  async function send(request: SendRequest) {
    if (!online || knownEmergency || busy.current || unresolvedReview) return;
    if (outgoing?.type === "failed" && outgoing.request.id !== request.id) return;
    busy.current = true;
    nearBottom.current = true;
    setOutgoing({ type: "sending", request, started: Date.now() });
    setLastTurn(null);
    setReview({ type: "idle" });
    setAnnouncement("");
    let id = latestConversationId.current;
    try {
      if (!id) {
        const created = newConversationSchema.parse(
          await api("/conversations", { method: "POST", body: {} }),
        );
        if (!mounted.current) return;
        id = created.id;
        latestConversationId.current = id;
        setCurrent(id);
        updateUrl(id);
        if (created.safety.decision === "EMERGENCY") {
          setLatchedReferral(created.safety.text ?? "");
          setOutgoing(null);
          setAnnouncement("");
          await refresh(id);
          return;
        }
      }
      const result = turnSchema.parse(
        await api(`/conversations/${id}/${request.type === "text" ? "messages" : "select"}`, {
          method: "POST",
          body:
            request.type === "text"
              ? { clientMessageId: request.id, text: request.text }
              : { clientMessageId: request.id, optionId: request.optionId },
        }),
      );
      if (!mounted.current || latestConversationId.current !== id) return;
      if (request.type === "option" && readUi(result.ui)?.type === "CONFIRM_ACTION")
        nextReviewFocus.current = true;
      setLastTurn({ id, result, request });
      setOutgoing(null);
      setShowIntent(false);
      if (result.safety.decision === "EMERGENCY") {
        const ui = readUi(result.ui);
        setLatchedReferral(
          ui?.type === "EMERGENCY_REFERRAL" ? (ui.referral?.text ?? result.assistant.text) : "",
        );
        setAnnouncement("");
        referee.current?.scrollIntoView({ block: "nearest", behavior: "instant" });
      } else {
        const ui = readUi(result.ui);
        setAnnouncement(
          ui?.type === "CONFIRM_ACTION"
            ? "Review is ready. This appointment has not been changed yet."
            : "A new assistant response is available.",
        );
      }
      localStateChanged();
      if ((await refresh(id)) && mounted.current && latestConversationId.current === id) setLastTurn(null);
    } catch (error) {
      if (!mounted.current) return;
      const definitiveClientError =
        error instanceof ApiError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 409 &&
        error.status !== 429;
      setOutgoing({
        type: "failed",
        request,
        message: humanError(error),
        canEdit: definitiveClientError && request.type === "text",
      });
      setAnnouncement("Message delivery could not be verified.");
      if (id) void refresh(id);
    } finally {
      busy.current = false;
    }
  }

  function formSend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    say(draft);
  }

  function keySend(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing &&
      event.nativeEvent.keyCode !== 229
    ) {
      event.preventDefault();
      say(draft);
    }
  }

  async function committed(action: Proposal, appointment: Appointment, id: string) {
    if (!mounted.current) return;
    nextReviewFocus.current = true;
    setReview({ type: "committed", action, appointment });
    setAnnouncement(
      action.kind === "CANCEL"
        ? "Appointment canceled."
        : action.kind === "RESCHEDULE"
          ? "Appointment changed."
          : "Appointment confirmed.",
    );
    localStateChanged();
    await Promise.allSettled([
      refresh(id),
      client.invalidateQueries({ queryKey: [actor.userId, "appointments"] }),
      client.invalidateQueries({ queryKey: [actor.userId, "appointment", appointment.id] }),
    ]);
  }

  async function confirm(action: Proposal, key = crypto.randomUUID()) {
    const id = latestConversationId.current;
    if (!id || !routine || busy.current || Date.parse(action.expiresAt) <= Date.now()) return;
    busy.current = true;
    setReview({ type: "confirming", action, key });
    setAnnouncement("Confirming this appointment request…");
    try {
      const result = confirmSchema.parse(
        await api(`/conversations/${id}/actions/${action.actionId}/confirm`, {
          method: "POST",
          body: {},
          idempotencyKey: key,
        }),
      );
      await committed(action, result.appointment, id);
    } catch (error) {
      if (!mounted.current) return;
      if (attemptIsUnknown(error) || (error instanceof ApiError && error.status === 429)) {
        setReview({ type: "unknown", action, key });
        setAnnouncement("The appointment outcome could not be verified.");
      } else {
        const message =
          error instanceof ApiError && error.code === "SLOT_CONFLICT" && action.kind === "RESCHEDULE"
            ? "That time is no longer available. Your original appointment has not changed."
            : humanError(error);
        if (error instanceof ApiError && error.code === "SCHEDULING_RESTRICTED") {
          const decision =
            typeof error.details === "object" && error.details !== null && "decision" in error.details
              ? error.details.decision
              : undefined;
          if (decision === "EMERGENCY") setLatchedReferral("");
        }
        nextReviewFocus.current = true;
        setReview({ type: "rejected", action, message });
        setAnnouncement("The appointment request was not confirmed.");
      }
      await refresh(id);
    } finally {
      busy.current = false;
    }
  }

  async function reconcile() {
    const id = latestConversationId.current;
    if (!id || review.type !== "unknown" || !online || busy.current) return;
    const { action, key } = review;
    busy.current = true;
    setReview({ type: "checking", action, key });
    try {
      const state = actionStatusSchema.parse(await api(`/conversations/${id}/actions/${action.actionId}`));
      if (!mounted.current) return;
      if (state.status === "CONSUMED" && state.appointment) await committed(action, state.appointment, id);
      else if (state.status === "PENDING") {
        setReview({
          type: "unknown",
          action,
          key,
          safeRetry: true,
          message:
            "We have not found a completed outcome. If still available, retry this same confirmation rather than starting a new one.",
        });
      } else if (state.status === "CONSUMED") {
        setReview({
          type: "unknown",
          action,
          key,
          message:
            "A prior result was found, but it could not be opened. Check your appointments or contact the clinic.",
        });
      } else {
        setReview({
          type: "rejected",
          action,
          message:
            "The service did not record a confirmed change for this request. Ask for a fresh review when scheduling is available.",
        });
      }
      await refresh(id);
    } catch (error) {
      if (mounted.current)
        setReview({
          type: "unknown",
          action,
          key,
          message: humanError(error) + " Do not start a duplicate request.",
        });
    } finally {
      busy.current = false;
    }
  }

  async function dismiss(action: Proposal) {
    const id = latestConversationId.current;
    if (!id || !online || busy.current || unresolvedReview) return;
    busy.current = true;
    setReview({ type: "dismissed", action });
    compose.current?.focus();
    setAnnouncement("Review closed. No appointment change was submitted.");
    try {
      dismissSchema.parse(
        await api(`/conversations/${id}/actions/${action.actionId}/dismiss`, { method: "POST", body: {} }),
      );
      localStateChanged();
    } catch {
      // An unknown dismissal never re-enables its local confirmation control.
    } finally {
      await refresh(id);
      busy.current = false;
    }
  }

  const lastAssistant = [...timelineFromServer].reverse().find((message) => message.role === "ASSISTANT");
  const currentUi = localTurn ? localUi : readUi(lastAssistant?.ui);
  const activeProposal = currentUi?.type === "CONFIRM_ACTION" ? currentUi : null;
  const chosenAction = review.type !== "idle" ? review.action : activeProposal;
  const latestMatches =
    !chosenAction ||
    !serverAction ||
    (serverAction.id === chosenAction.actionId && serverAction.status === "PENDING");
  const chosenScope =
    !review || review.type === "idle" || review.action.actionId === chosenAction?.actionId
      ? review
      : { type: "idle" as const };
  const displayAction =
    chosenAction &&
    (routine || unresolvedReview || chosenScope.type === "rejected" || chosenScope.type === "committed");
  const choices =
    currentUi?.type === "SLOT_OPTIONS" ||
    currentUi?.type === "DOCTOR_OPTIONS" ||
    currentUi?.type === "APPOINTMENT_OPTIONS"
      ? currentUi
      : null;
  const hasTimeline = timelineFromServer.length > 0 || outgoing !== null || localTurn;
  const title = clinic.isError ? "Appointment assistant" : (clinic.data?.name ?? "Appointment assistant");
  const elapsed = outgoing?.type === "sending" ? clock - outgoing.started : 0;
  const isGone = hiddenTimeline;
  const afterRestrictions = (!knownEmergency && !isGone) || unresolvedReview;
  useEffect(() => {
    if (displayAction && nextReviewFocus.current && actionSpotlight.current) {
      nextReviewFocus.current = false;
      actionSpotlight.current.focus();
    }
  }, [displayAction, chosenScope.type]);

  return (
    <div className="chat-workspace">
      <div className="chat-workspace-heading">
        <div>
          <p className="eyebrow">{title}</p>
          <h1>Appointment assistant</h1>
        </div>
        <div className="chat-heading-actions">
          {mode === "mock" && <span className="mock-label">Demo AI mode</span>}
          <HistoryChoices
            entries={conversations.data?.conversations ?? []}
            current={current}
            onChoose={chooseChat}
            onNew={() => chooseChat(null)}
            disabled={uiPending || Boolean(outgoing) || unresolvedReview}
          />
        </div>
      </div>
      <div ref={referee} className="chat-referral">
        {decision && decision !== "SAFE" && (
          <SchedulingRestriction
            decision={decision}
            text={decision === "EMERGENCY" ? latchedReferral || emergencyText : fallbackText}
          />
        )}
      </div>
      {!online && (
        <div className="offline-indicator">
          <WifiOff aria-hidden="true" size={17} />
          <span>Offline. Reconnect before sending messages or confirming changes.</span>
        </div>
      )}
      <div
        ref={timeline}
        className="timeline"
        tabIndex={0}
        aria-label="Conversation messages"
        onScroll={(event) => {
          const element = event.currentTarget;
          nearBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 96;
          if (nearBottom.current) setHasNew(false);
        }}
      >
        <div className="timeline-inner">
          {!hasTimeline && !current && !knownEmergency && (
            <div className="chat-welcome">
              <div className="chat-welcome-mark">
                <Brand compact />
                <span>Scheduling workspace</span>
              </div>
              <h2>How can we help with your visit?</h2>
              <p>Find an appointment, manage a visit, or get answers about the clinic.</p>
              <p className="caption first-privacy">
                This assistant cannot diagnose or recommend treatment. Relevant information you share may be
                processed by an AI provider and summarized for your assigned doctor. For an emergency, contact
                local emergency services.
              </p>
              {!showIntent && <StarterActions onSend={say} disabled={!routine || !canSend} />}
            </div>
          )}
          {showIntent && intent && !knownEmergency && (
            <Panel className="deep-link-review stack">
              <h2>
                {intent.kind === "cancel"
                  ? "Review cancellation options"
                  : "Review appointment change options"}
              </h2>
              {selectedAppointment.isPending ? (
                <LoadingState text="Checking your appointment…" />
              ) : selectedAppointment.isError ? (
                <ErrorState error={selectedAppointment.error} title="This appointment is unavailable" />
              ) : selectedAppointment.data.canModify ? (
                <>
                  <b>{selectedAppointment.data.doctorName}</b>
                  <DateTimeLabel {...selectedAppointment.data} />
                  <p className="caption">No change will be made until you explicitly confirm it.</p>
                  <Button
                    variant="outline"
                    disabled={!canSend || !routine}
                    onClick={() => {
                      const action = intent.kind === "cancel" ? "Cancel" : "Reschedule";
                      say(
                        `${action} appointment ${intent.appointmentId}`,
                        intent.kind === "cancel"
                          ? "I want to cancel this appointment."
                          : "I want to change the time of this appointment.",
                      );
                    }}
                  >
                    {intent.kind === "cancel" ? "Review cancellation" : "Start appointment change"}
                  </Button>
                </>
              ) : (
                <p className="muted">This appointment cannot be changed online.</p>
              )}
            </Panel>
          )}
          {conversations.isError && (
            <ErrorState
              error={conversations.error}
              title="Could not verify the current scheduling status"
              onRetry={() => void conversations.refetch()}
            />
          )}
          {current && messages.isPending && !outgoing && !localTurn && (
            <LoadingState text="Loading this conversation…" skeleton />
          )}
          {messages.isError && (
            <ErrorState
              error={messages.error}
              title={isGone ? "Conversation unavailable" : "Could not load messages"}
              onRetry={isGone ? () => chooseChat(null) : () => void messages.refetch()}
            />
          )}
          {timelineFromServer.map((message, index) => {
            const messageUi = readUi(message.ui);
            const isHistoricalRestriction =
              messageUi?.type === "EMERGENCY_REFERRAL" || messageUi?.type === "SAFETY_FALLBACK";
            const previous = timelineFromServer[index - 1];
            const day = dayFormat.format(new Date(message.createdAt));
            const newDay = !previous || day !== dayFormat.format(new Date(previous.createdAt));
            return (
              <div className="timeline-entry" key={message.id}>
                {newDay && (
                  <p className="timeline-day">
                    <time dateTime={message.createdAt}>{day}</time>
                  </p>
                )}
                {isHistoricalRestriction ? (
                  message === lastAssistant && decision !== "SAFE" ? null : (
                    <div className="historical-safety">
                      <SchedulingRestriction
                        decision={messageUi.type === "EMERGENCY_REFERRAL" ? "EMERGENCY" : "UNCERTAIN"}
                        text={messageUi.referral?.text ?? message.text}
                        history
                      />
                    </div>
                  )
                ) : (
                  <Bubble
                    by={message.role}
                    text={message.text}
                    time={clockFormat.format(new Date(message.createdAt))}
                  />
                )}
              </div>
            );
          })}
          {lastTurn && localTurn && (
            <>
              {matchingMessage < 0 && <Bubble by="USER" text={lastTurn.request.label} />}
              {localUi?.type !== "EMERGENCY_REFERRAL" &&
                localUi?.type !== "SAFETY_FALLBACK" &&
                !knownEmergency && <Bubble by="ASSISTANT" text={lastTurn.result.assistant.text} />}
            </>
          )}
          {outgoing &&
            !timelineFromServer.some((message) => message.clientMessageId === outgoing.request.id) && (
              <Bubble
                by="USER"
                text={outgoing.request.label}
                pending={outgoing.type === "sending"}
                failure={outgoing.type === "failed"}
              />
            )}
          {outgoing?.type === "sending" && !knownEmergency && (
            <div className="turn-status">
              <LoadingState
                text={elapsed > 8000 ? "This is taking longer than usual…" : "Waiting for the assistant…"}
              />
            </div>
          )}
          {outgoing?.type === "failed" && !knownEmergency && (
            <Alert tone="warning" title="This message may not have reached the assistant">
              <p>{outgoing.message}</p>
              <div className="row">
                <Button disabled={!online} variant="outline" onClick={() => void send(outgoing.request)}>
                  Retry this message
                </Button>
                {outgoing.canEdit && (
                  <Button
                    variant="ghost"
                    onClick={() => {
                      if (outgoing.request.type === "text") setDraft(outgoing.request.text);
                      setOutgoing(null);
                      compose.current?.focus();
                    }}
                  >
                    Edit message
                  </Button>
                )}
              </div>
            </Alert>
          )}
          {!currentUi && !outgoing && !knownEmergency && (
            <Alert tone="warning" title="This response cannot be displayed safely">
              No action is available from this response. Ask for fresh options or contact the clinic.
            </Alert>
          )}
          {choices && routine && !unresolvedReview && review.type === "idle" && (
            <ChoiceCards
              ui={choices}
              selecting={!canSend}
              onSelect={(optionId, label) => {
                if (canSend && routine)
                  void send({ type: "option", id: crypto.randomUUID(), optionId, label });
              }}
            />
          )}
          {displayAction && chosenAction && (
            <div className="chat-card-list" tabIndex={-1} ref={actionSpotlight}>
              <ActionReview
                action={chosenAction}
                state={chosenScope}
                clinic={clinic.isError ? undefined : clinic.data}
                disabled={Boolean(outgoing) || !online}
                expired={
                  Date.parse(chosenAction.expiresAt) <= clock ||
                  (!latestMatches && chosenScope.type === "idle" && !localTurn)
                }
                available={routine && (latestMatches || Boolean(localTurn))}
                confirm={() => {
                  void confirm(chosenAction, chosenScope.type === "unknown" ? chosenScope.key : undefined);
                }}
                dismiss={() => {
                  void dismiss(chosenAction);
                }}
                reconcile={() => {
                  void reconcile();
                }}
              />
            </div>
          )}
          {!unresolvedReview && review.type !== "committed" && priorReceipt && (
            <div className="chat-card-list">
              <BookingReceipt {...priorReceipt} historical />
            </div>
          )}
        </div>
      </div>
      {hasNew && (
        <div className="jump-row">
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              const view = timeline.current;
              if (view) view.scrollTop = view.scrollHeight;
              nearBottom.current = true;
              setHasNew(false);
            }}
          >
            <ArrowDown size={16} aria-hidden="true" /> Jump to latest
          </Button>
        </div>
      )}
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>
      {afterRestrictions && !knownEmergency && !isGone && (
        <div className="composer-wrap">
          <form className="composer" aria-label="Send a message" onSubmit={formSend}>
            <label className="sr-only" htmlFor="chat-draft">
              Message
            </label>
            <textarea
              value={draft}
              id="chat-draft"
              ref={compose}
              rows={1}
              maxLength={maxMessage}
              placeholder="Ask about appointments or clinic information…"
              onKeyDown={keySend}
              onChange={(event) => setDraft(event.currentTarget.value)}
              disabled={unresolvedReview || !online}
              aria-describedby={draft.length > 3600 ? "draft-count" : undefined}
            />
            <Button
              type="submit"
              className="send-button"
              disabled={!canSend || !draft.trim()}
              aria-label="Send message"
            >
              <Send size={17} aria-hidden="true" />
              <span>Send</span>
            </Button>
            {draft.length > 3600 && (
              <span id="draft-count" className="caption draft-count">
                {maxMessage - draft.length} characters remaining
              </span>
            )}
          </form>
          <p className="composer-disclosure">
            <ShieldCheck size={15} aria-hidden="true" /> Scheduling only. This assistant does not provide
            medical advice.
          </p>
        </div>
      )}
      {knownEmergency && (
        <p className="composer-disclosure restricted-disclosure">
          <ShieldCheck size={15} aria-hidden="true" /> Your existing appointments have not been automatically
          canceled.
        </p>
      )}
    </div>
  );
}
