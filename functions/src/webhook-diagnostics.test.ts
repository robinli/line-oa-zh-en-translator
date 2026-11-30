import {EventEmitter} from "node:events";
import {expect, it, vi} from "vitest";
import {safeEventFailureDiagnostic, observeWebhookLifecycle} from "./webhook-diagnostics.js";
import {DeadlineScope, TranslationDeadlineError} from "./translation-deadline.js";
import {SolServiceError} from "./sol-review-types.js";
import {ArchivePersistenceError} from "./conversation-archive.js";

it("reports fixed error classification without provider body, stack, string codes or secrets", () => {
  const error = Object.assign(Error("PRIVATE token and conversation"), {code: "PRIVATE-CODE", status: 503});
  expect(safeEventFailureDiagnostic(error)).toEqual({errorName: "Error", scopeActive: true, httpStatus: 503});
  expect(JSON.stringify(safeEventFailureDiagnostic(error))).not.toContain("PRIVATE");
  expect(safeEventFailureDiagnostic(Object.assign(Error("private"), {name: "PRIVATE", code: 14}))).toMatchObject({errorName: "UnknownError", errorCode: 14});
});
it("preserves existing safe Sol storage and archive causes", () => {
  expect(safeEventFailureDiagnostic(new SolServiceError("review", "sol_stage_store_error", {operation: "begin", kind: "timeout", elapsedMs: 2010}))).toMatchObject({errorName: "SolServiceError", solCode: "sol_stage_store_error", solStage: "review", storageOperation: "begin", storageErrorKind: "timeout", storageElapsedMs: 2010});
  expect(safeEventFailureDiagnostic(new ArchivePersistenceError("archive_config_missing"))).toMatchObject({archiveCause: "archive_config_missing"});
});
it("distinguishes a closed deadline scope without throwing or reviving it", async () => {
  const scope = new DeadlineScope(Date.now() + 1000);
  await scope.run(async () => {scope.close(); expect(safeEventFailureDiagnostic(new TranslationDeadlineError())).toMatchObject({errorName: "TranslationDeadlineError", scopeActive: false});}).catch(() => {});
});
it("records request abort, response close and finish order without body or credentials", () => {
  const req = Object.assign(new EventEmitter(), {header: (name: string) => ({"user-agent": "LineBotWebhook/2.0", "x-envoy-expected-rq-timeout-ms": "2000", "x-cloud-run-deadline": "PRIVATE", authorization: "PRIVATE"} as Record<string, string>)[name]});
  const res = Object.assign(new EventEmitter(), {statusCode: 200}), logger = {info: vi.fn(), warn: vi.fn(), error: vi.fn()};
  observeWebhookLifecycle(req, res, logger, Date.now());
  req.emit("aborted"); res.emit("close"); res.emit("finish");
  const rows = logger.info.mock.calls.map(row => row[1]);
  expect(rows.map(row => row.phase)).toEqual(["start", "request_aborted", "response_close", "response_finish"]);
  expect(rows[2].responseFinished).toBe(false); expect(rows[3].responseFinished).toBe(true);
  expect(rows[0].timeoutHeaders).toEqual({"x-envoy-expected-rq-timeout-ms": "2000"});
  expect(JSON.stringify(rows)).not.toContain("PRIVATE");
});
it("a diagnostic logger failure does not affect the HTTP lifecycle", () => {
  const req = Object.assign(new EventEmitter(), {header: () => undefined}), res = Object.assign(new EventEmitter(), {statusCode: 200});
  const logger = {info: vi.fn(() => {throw Error("private");}), warn: vi.fn(), error: vi.fn()};
  expect(() => {observeWebhookLifecycle(req, res, logger, Date.now());res.emit("finish");res.emit("close");}).not.toThrow();
});
