import { apiPrefix } from "@smartclinic/contracts";

export { apiPrefix };

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly requestId?: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export const invalidSessionEvent = "smartclinic:invalid-session";

type ApiOptions = {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  body?: unknown;
  signal?: AbortSignal;
  idempotencyKey?: string;
};

const messages: Record<string, string> = {
  INVALID_CREDENTIALS: "The email or password was not accepted.",
  AUTHENTICATION_REQUIRED: "Your session has ended. Sign in again to continue.",
  SLOT_CONFLICT: "This time is no longer available. Choose another time.",
  STALE_VERSION: "This record changed. Reload it before making another change.",
  STALE_SCHEDULE: "The schedule changed. Reload it before saving again.",
  PROPOSAL_EXPIRED: "This review has expired. Ask the assistant for fresh times.",
  ACTION_EXPIRED: "This review has expired. Ask the assistant for fresh times.",
  ACTION_STALE: "This review is no longer current. Ask the assistant for fresh times.",
  ACTION_UNAVAILABLE: "This review is no longer available. Ask the assistant for fresh times.",
  SCHEDULING_RESTRICTED: "Routine scheduling is not available. Check the current referral information.",
  SAFETY_RESTRICTED: "Routine scheduling is not available. Check the current referral information.",
  SAFETY_IN_PROGRESS: "A safety check is still underway. Check the current conversation.",
  TURN_IN_PROGRESS: "The assistant is still handling this message. Check again in a moment.",
  RULE_CONFLICT: "These hours would leave an existing appointment outside working hours.",
  SCHEDULE_CONFLICT: "These hours would leave an existing appointment outside working hours.",
  BLOCK_CONFLICT: "This time overlaps an existing calendar entry.",
  IDEMPOTENCY_CONFLICT: "This request no longer matches the original request.",
};

function fallback(status: number): string {
  if (status === 401) return "Your session has ended. Sign in again to continue.";
  if (status === 403 || status === 404) return "This page or action is not available to your account.";
  if (status === 409) return "This request conflicts with the latest information. Refresh before continuing.";
  if (status === 429) return "Too many requests. Wait a little before trying again.";
  if (status >= 400 && status < 500)
    return "The request could not be accepted. Check the information you entered.";
  return "The service did not return a usable response. Please check again.";
}

function record(x: unknown): Record<string, unknown> | null {
  return typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Record<string, unknown>) : null;
}

function safeCode(x: unknown): string | undefined {
  return typeof x === "string" && /^[A-Z0-9_]{1,60}$/.test(x) ? x : undefined;
}

function safeRequestId(x: unknown): string | undefined {
  return typeof x === "string" && /^[a-z0-9_-]{1,80}$/i.test(x) ? x : undefined;
}

export function invalidResponse(): ApiError {
  return new ApiError(
    502,
    "INVALID_RESPONSE",
    "The service did not return a usable response. Please check again.",
  );
}

export const authenticationPaths = new Set(["/auth/register", "/auth/login", "/auth/logout"]);

async function request(
  path: string,
  method: NonNullable<ApiOptions["method"]>,
  options: ApiOptions,
  csrf?: string,
): Promise<unknown> {
  if (!path.startsWith("/") || path.startsWith("//")) throw invalidResponse();
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (csrf) headers["X-CSRF-Token"] = csrf;
  if (options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;
  let response: Response;
  try {
    response = await fetch(apiPrefix + path, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    throw new ApiError(0, "NETWORK", "We could not reach the service. Check your connection.");
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = undefined;
  }
  if (!response.ok) {
    if (response.status === 401 && !authenticationPaths.has(path) && typeof window !== "undefined") {
      window.dispatchEvent(new Event(invalidSessionEvent));
    }
    const error = record(record(payload)?.error);
    const code = safeCode(error?.code) ?? "REQUEST_FAILED";
    const requestId = safeRequestId(error?.requestId ?? response.headers.get("x-request-id"));
    const message =
      response.status === 401 && path === "/auth/login"
        ? "The email or password was not accepted."
        : ((Object.hasOwn(messages, code) ? messages[code] : undefined) ?? fallback(response.status));
    throw new ApiError(response.status, code, message, requestId, error?.details);
  }
  if (payload === undefined) throw invalidResponse();
  return payload;
}

export async function api<T>(path: string, options: ApiOptions = {}): Promise<T> {
  const method = options.method ?? "GET";
  let csrf: string | undefined;
  if (method !== "GET" && path !== "/auth/login" && path !== "/auth/register") {
    // A session-bound token is fetched just in time and never persisted by the browser.
    const value = record(
      await request("/auth/csrf", "GET", options.signal ? { signal: options.signal } : {}),
    );
    csrf = typeof value?.token === "string" && value.token.length <= 512 ? value.token : undefined;
    if (!csrf) throw invalidResponse();
  }
  return (await request(path, method, options, csrf)) as T;
}

export function attemptIsUnknown(error: unknown): boolean {
  return !(error instanceof ApiError) || error.status === 0 || error.status >= 500;
}

export function humanError(error: unknown): string {
  return error instanceof ApiError ? error.message : "Something went wrong. Please check again.";
}
