import { type ArgumentsHost, Catch, HttpException, type ExceptionFilter } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { ZodError } from "zod";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export function requestId(req: Request): string {
  return typeof req.res?.locals.requestId === "string" ? req.res.locals.requestId : randomUUID();
}

const clientErrors: Record<number, [string, string]> = {
  400: ["INVALID_REQUEST", "Check your request and try again."],
  401: ["UNAUTHENTICATED", "Sign in to continue."],
  403: ["FORBIDDEN", "You do not have access to this action."],
  404: ["NOT_FOUND", "This record was not found."],
  405: ["METHOD_NOT_ALLOWED", "This request method is not supported."],
  413: ["PAYLOAD_TOO_LARGE", "The request is too large."],
  415: ["UNSUPPORTED_MEDIA_TYPE", "Use a JSON request."],
  429: ["RATE_LIMITED", "Too many requests. Please try again later."],
  503: ["UNAVAILABLE", "The service is temporarily unavailable."],
};

@Catch()
export class SafeExceptionFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const res = http.getResponse<Response>();
    const req = http.getRequest<Request>();
    if (res.headersSent) {
      res.end();
      return;
    }
    const id = requestId(req);
    let status = 500,
      code = "INTERNAL_ERROR",
      message = "Something went wrong. Please try again.";
    let details: Record<string, unknown> | undefined;
    if (error instanceof ApiError) ({ status, code, message, details } = error);
    else if (error instanceof ZodError) [status, code, message] = [400, ...clientErrors[400]];
    else if (error instanceof HttpException && clientErrors[error.getStatus()]) {
      status = error.getStatus();
      [code, message] = clientErrors[status];
    } else if (typeof error === "object" && error !== null && "type" in error) {
      if (error.type === "entity.too.large") [status, code, message] = [413, ...clientErrors[413]];
      else if (error.type === "entity.parse.failed") [status, code, message] = [400, ...clientErrors[400]];
    }
    if (status >= 500) console.error(JSON.stringify({ event: "api_error", requestId: id, code, status }));
    res.setHeader("Cache-Control", "no-store");
    res.status(status).json({ error: { code, message, requestId: id, ...(details ? { details } : {}) } });
  }
}
