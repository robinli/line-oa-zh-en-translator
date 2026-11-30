import {assertDeadlineActive, TranslationDeadlineError} from "./translation-deadline.js";
import {SolServiceError} from "./sol-review-types.js";
import {ArchivePersistenceError, ArchiveRedactedError} from "./conversation-archive.js";
import type {WebhookLogger} from "./webhook.js";

export function safeEventFailureDiagnostic(error: unknown, receivedAtMs?: number, deadlineAtMs?: number): Record<string, unknown> {
  let scopeActive = true;
  try {assertDeadlineActive();} catch {scopeActive = false;}
  const errorName = error instanceof TranslationDeadlineError ? "TranslationDeadlineError" :
    error instanceof SolServiceError ? "SolServiceError" : error instanceof ArchivePersistenceError ? "ArchivePersistenceError" :
      error instanceof ArchiveRedactedError ? "ArchiveRedactedError" : error instanceof Error &&
      ["Error", "TypeError", "RangeError", "AbortError", "TimeoutError"].includes(error.name) ? error.name : "UnknownError";
  const result: Record<string, unknown> = {errorName, scopeActive};
  try {
    const value = error as {code?: unknown; status?: unknown} | null;
    if (typeof value?.code === "number" && Number.isSafeInteger(value.code)) result.errorCode = value.code;
    if (typeof value?.status === "number" && Number.isInteger(value.status) && value.status >= 100 && value.status <= 599) result.httpStatus = value.status;
  } catch { /* Arbitrary provider objects are not diagnostic payloads. */ }
  if (error instanceof SolServiceError) Object.assign(result, {solCode: error.code, solStage: error.stage,
    ...(error.storage ? {storageOperation: error.storage.operation, storageErrorKind: error.storage.kind, storageElapsedMs: error.storage.elapsedMs} : {})});
  if (error instanceof ArchivePersistenceError) result.archiveCause = error.reason;
  const now = Date.now();
  if (receivedAtMs !== undefined && Number.isFinite(receivedAtMs)) result.elapsedMs = Math.max(0, now - receivedAtMs);
  if (deadlineAtMs !== undefined && Number.isFinite(deadlineAtMs)) result.remainingMs = deadlineAtMs - now;
  return result;
}

interface LifecycleRequest {header(name: string): string | undefined; once(event: "aborted", listener: () => void): unknown}
interface LifecycleResponse {statusCode: number; once(event: "finish" | "close", listener: () => void): unknown}
export function observeWebhookLifecycle(request: LifecycleRequest, response: LifecycleResponse, logger: WebhookLogger, receivedAtMs: number): void {
  let finished = false;
  const client = request.header("user-agent") === "LineBotWebhook/2.0" ? "line" : "other";
  const timeoutHeaders: Record<string, string> = {};
  for (const name of ["grpc-timeout", "x-envoy-expected-rq-timeout-ms", "x-envoy-upstream-rq-timeout-ms", "x-cloud-run-deadline"]) {
    const value = request.header(name);
    if (value && /^\d{1,12}(?:ms|[HMSmun])?$/u.test(value)) timeoutHeaders[name] = value;
  }
  const log = (phase: string) => {
    try {logger.info("Webhook HTTP lifecycle.", {reason: "webhook_http_lifecycle", phase, client,
      elapsedMs: Math.max(0, Date.now() - receivedAtMs), responseFinished: finished, status: response.statusCode,
      ...(phase === "start" && Object.keys(timeoutHeaders).length ? {timeoutHeaders} : {})});} catch { /* Advisory only. */ }
  };
  log("start");
  request.once("aborted", () => log("request_aborted"));
  response.once("finish", () => {finished = true; log("response_finish");});
  response.once("close", () => log("response_close"));
}
