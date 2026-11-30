import {expect, it, vi} from "vitest";
import {DevEventSession, initialOperation, type DevEventOperationStore, type DevEventOperation} from "./dev-event-operation.js";
import {FirestoreDevEventOperationStore} from "./dev-event-operation-store.js";
import {SolReviewedTranslator} from "./sol-reviewed-translator.js";
import {copySolReviewRecord, newSolReviewRecord, SolServiceError, type SolReviewRecord} from "./sol-review-types.js";
import {DeadlineScope} from "./translation-deadline.js";
import type {Firestore} from "firebase-admin/firestore";

function fixture(lost: "begin" | "finish", committed = true, slow = false) {
  const original = initialOperation({webhookEventId: "receipt"});
  let durable = structuredClone(original);
  const save = async (record: SolReviewRecord, point: "begin" | "finish") => {
    if (point !== lost || committed) durable.telemetry.solReview = copySolReviewRecord(record);
    if (point === lost) {
      if (slow) await new Promise(resolve => setTimeout(resolve, 2200));
      throw Object.assign(new Error("PRIVATE SDK MESSAGE"), {code: 4});
    }
  };
  const confirm = vi.fn(async (owner, expected) => owner.ownerAttempt === durable.ownerAttempt &&
    JSON.stringify(copySolReviewRecord(durable.telemetry.solReview!)) === JSON.stringify(expected));
  const store: DevEventOperationStore = {claim: vi.fn(), reserveProvider: vi.fn(),
    beginSolStage: async (_owner, _stage, t) => save(t.solReview!, "begin"),
    update: async (_owner, _patch, t) => save(t.solReview!, "finish"), confirmSolStage: confirm};
  const session = new DevEventSession(store, original, original);
  session.setDeadline(Date.now() + 50000);
  const nmt = {translate: vi.fn(), translateCandidate: vi.fn(async () => ({origin: "nmt" as const, text: "Please confirm tomorrow.", ranges: []}))};
  const sol = {review: vi.fn(async () => ({verdict: "OK" as const, reason: "complete", usage: {inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, reasoningTokens: 0}})), rewrite: vi.fn()};
  const translator = new SolReviewedTranslator(nmt, sol, {begin: (stage, r) => session.beginSolStage(stage, r), finish: (stage, r) => session.finishSolStage(stage, r)}, []);
  return {translator, session, sol, nmt, confirm, store, durable: () => durable,
    run: () => translator.translate("請確認明天。", "zh-TW", "en", {deadlineAtMs: Date.now() + 50000})};
}

it.each(["begin", "finish"] as const)("reconciles begin or buffers finish (%s), without resending a model", async point => {
  const t = fixture(point);
  expect(await t.run()).toBe("Please confirm tomorrow.");
  expect(t.confirm).toHaveBeenCalledTimes(point === "begin" ? 1 : 0); expect(t.nmt.translateCandidate).toHaveBeenCalledOnce();
  expect(t.session.telemetry.solReview?.review.status).toBe("succeeded");
  if (point === "finish") expect(t.durable().telemetry.solReview?.review.status).toBe("started");
  expect(t.sol.review).toHaveBeenCalledOnce(); expect(t.sol.rewrite).not.toHaveBeenCalled();
});
it.each(["begin", "finish"] as const)("a slow %s write only delays required begin control, never finish metadata", async point => {
  vi.useFakeTimers();
  try {
    const t = fixture(point, true, true), result = t.run();
    await vi.advanceTimersByTimeAsync(2100);
    expect(await result).toBe("Please confirm tomorrow.");
    await vi.advanceTimersByTimeAsync(500);
    expect(t.sol.review).toHaveBeenCalledOnce(); expect(t.confirm).toHaveBeenCalledTimes(point === "begin" ? 1 : 0);
  } finally {vi.useRealTimers();}
});
it.each(["begin", "finish"] as const)("an unavailable %s write blocks begin but cannot erase a buffered finish", async point => {
  const t = fixture(point, false);
  if (point === "begin") await expect(t.run()).rejects.toMatchObject({code: "sol_stage_store_error", storage: {operation: point, kind: "timeout"}});
  else {
    await expect(t.run()).resolves.toBe("Please confirm tomorrow.");
    await expect(t.session.complete()).rejects.toMatchObject({code: 4});
    expect(t.session.telemetry.solReview?.review.status).toBe("succeeded");
    expect(t.confirm).not.toHaveBeenCalled();
  }
  expect(t.sol.review).toHaveBeenCalledTimes(point === "begin" ? 0 : 1);
  expect(t.sol.rewrite).not.toHaveBeenCalled();
});
it("never reconciles a second admission of the same stage in one live session", async () => {
  const t = fixture("begin"), r = newSolReviewRecord(); r.review.status = "started";
  await t.session.beginSolStage("review", r);
  await expect(t.session.beginSolStage("review", r)).rejects.toThrow("already_started");
  expect(t.confirm).toHaveBeenCalledOnce();
});
it("does not reconcile or admit a model after its enclosing scope expires", async () => {
  vi.useFakeTimers();
  try {
    const t = fixture("begin", true, true);
    const result = new DeadlineScope(Date.now() + 50).run(t.run).catch(e => e);
    await vi.advanceTimersByTimeAsync(2300); expect(await result).toBeInstanceOf(Error);
    expect(t.sol.review).not.toHaveBeenCalled(); expect(t.confirm).not.toHaveBeenCalled();
  } finally {vi.useRealTimers();}
});
it.each(["match", "owner", "fence", "completed", "delivery", "record"])("Firestore receipt validates owner, fence, completion and the exact record (%s)", async kind => {
  const expected = newSolReviewRecord(); expected.review.status = "started";
  const original = initialOperation({webhookEventId: "firestore-receipt"});
  const row: DevEventOperation = structuredClone(original); row.telemetry.solReview = copySolReviewRecord(expected);
  if (kind === "owner") row.ownerAttempt = "different";
  if (kind === "fence") (row as {fence: number}).fence = 2;
  if (kind === "completed") row.completedAt = new Date().toISOString();
  if (kind === "delivery") row.deliveryStatus = "delivery_started";
  if (kind === "record") row.telemetry.solReview.review.status = "succeeded";
  const firestore = {collection: () => ({doc: () => ({get: async () => ({data: () => row})})})};
  const store = new FirestoreDevEventOperationStore(firestore as unknown as Firestore, "line-auto-translate-bot-dev");
  if (["owner", "fence", "completed"].includes(kind)) await expect(store.confirmSolStage(original, expected)).rejects.toThrow("owner_invalid");
  else expect(await store.confirmSolStage(original, expected)).toBe(kind === "match");
});
it("safe diagnostic metadata excludes raw database errors", async () => {
  const t = fixture("begin", false);
  try {await t.run(); throw Error("expected failure");} catch (error) {
    expect(error).toBeInstanceOf(SolServiceError);
    expect(JSON.stringify(error)).not.toContain("PRIVATE");
  }
});
