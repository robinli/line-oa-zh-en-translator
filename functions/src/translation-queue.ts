import {createHash, randomUUID} from "node:crypto";
import {FieldValue, type Firestore} from "firebase-admin/firestore";
import {ARCHIVE_MESSAGES, captureArchiveEvent} from "./conversation-archive.js";
import {verifyLineSignature} from "./signature.js";
import {processLineWebhook, type WebhookRequest, type WebhookResponse, type WebhookDependencies, type WebhookLogger} from "./webhook.js";

export const TRANSLATION_JOBS = "lineTranslationJobs";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const scrub = () => ({rawBody: FieldValue.delete(), signature: FieldValue.delete()});

// Only authenticated payloads enter this private, transient queue. Never log payloads/tokens.
export async function enqueueTranslation(request: WebhookRequest, firestore: Firestore, channelSecret: string,
  receivedAtMs: number, logger: WebhookLogger): Promise<WebhookResponse> {
  if (request.method !== "POST") return {status: 405, body: {ok: false, error: "Method not allowed"}};
  if (!request.signature || !verifyLineSignature(request.rawBody, channelSecret, request.signature)) {
    return {status: 401, body: {ok: false, error: "Invalid signature"}};
  }
  if (request.rawBody.length > 128 * 1024) return {status: 413, body: {ok: false, error: "Webhook too large"}};
  let body: Record<string, unknown>;
  try {body = object(JSON.parse(request.rawBody.toString("utf8")));}
  catch {return {status: 400, body: {ok: false, error: "Invalid JSON"}};}
  if (!Array.isArray(body.events)) return {status: 400, body: {ok: false, error: "Invalid webhook body"}};
  if (!body.events.length) return {status: 200, body: {ok: true, processed: 0, ignored: 0, failed: 0}};
  const keys = body.events.map(item => {
    const event = object(item), source = object(event.source), message = object(event.message);
    return typeof event.webhookEventId === "string" ? ["event", event.webhookEventId] :
      typeof message.id === "string" ? [event.type, source.groupId ?? source.userId ?? source.roomId, message.id] : ["raw", hash(request.rawBody.toString("utf8"))];
  });
  const jobId = hash(JSON.stringify(keys)), ref = firestore.collection(TRANSLATION_JOBS).doc(jobId);
  try {
    const created = await firestore.runTransaction(async tx => {
      const previous = await tx.get(ref);
      if (previous.exists) return false;
      // Install unsend fences at intake, before a concurrently running translation can reply.
      for (const event of body.events as unknown[]) {
        if (object(event).type !== "unsend") continue;
        const record = captureArchiveEvent(event, new Date(receivedAtMs));
        if (record?.messageKey) tx.set(firestore.collection(ARCHIVE_MESSAGES).doc(record.messageKey), {
          groupId: record.groupId, messageId: record.messageId, redacted: true, sourceText: null, transcript: null,
          metadata: {}, unsentAt: record.eventTime, updatedAt: new Date(receivedAtMs),
        }, {merge: true});
      }
      tx.create(ref, {schemaVersion: 1, status: "pending", receivedAtMs, deadlineAtMs: receivedAtMs + 50_000,
        rawBody: request.rawBody, signature: request.signature, eventCount: keys.length,
        createdAt: new Date(receivedAtMs), expiresAt: new Date(receivedAtMs + 86_400_000)});
      return true;
    }, {maxAttempts: 2});
    logger.info("Translation batch queued.", {reason: "translation_queued", jobId, eventCount: keys.length, duplicate: !created});
    return {status: 200, body: {ok: true}};
  } catch {
    logger.error("Translation queue admission failed.", {reason: "translation_enqueue_error", jobId});
    return {status: 503, body: {ok: false, error: "Translation queue unavailable"}};
  }
}

export async function processTranslationJob(jobId: string, firestore: Firestore,
  dependencies: (receivedAtMs: number) => WebhookDependencies, logger: WebhookLogger): Promise<void> {
  const ref = firestore.collection(TRANSLATION_JOBS).doc(jobId), owner = randomUUID();
  const job = await firestore.runTransaction(async tx => {
    const snapshot = await tx.get(ref);
    if (!snapshot.exists || ["complete", "failed", "expired"].includes(snapshot.get("status"))) return null;
    const receivedAtMs: unknown = snapshot.get("receivedAtMs");
    if (typeof receivedAtMs !== "number" || !Number.isSafeInteger(receivedAtMs) || Date.now() >= receivedAtMs + 50_000) {
      tx.update(ref, {...scrub(), status: "expired", reason: "reply_deadline_expired", finishedAt: new Date()});
      logger.warn("Translation job expired before completion.", {reason: "translation_job_expired", jobId});
      return null;
    }
    // Eventarc is at-least-once. Never take over an operation with uncertain external effects.
    if (snapshot.get("status") === "processing") throw new Error("translation_job_in_progress_retry_later");
    const rawBody: unknown = snapshot.get("rawBody"), signature: unknown = snapshot.get("signature");
    if (!(rawBody instanceof Uint8Array) || typeof signature !== "string") {
      tx.update(ref, {...scrub(), status: "failed", reason: "invalid_queue_payload", finishedAt: new Date()});
      return null;
    }
    tx.update(ref, {status: "processing", owner, startedAt: new Date()});
    return {receivedAtMs, rawBody: Buffer.from(rawBody), signature};
  }, {maxAttempts: 2});
  if (!job) return;
  logger.info("Translation worker started.", {reason: "translation_worker_started", jobId, queueDelayMs: Date.now() - job.receivedAtMs});
  let result: WebhookResponse;
  try {
    result = await processLineWebhook({method: "POST", rawBody: job.rawBody, signature: job.signature}, dependencies(job.receivedAtMs));
  } catch {
    logger.error("Translation worker failed.", {reason: "translation_worker_error", jobId});
    result = {status: 500, body: {ok: false, error: "worker_processing_error"}};
  }
  await firestore.runTransaction(async tx => {
    const snapshot = await tx.get(ref);
    if (snapshot.get("owner") !== owner || snapshot.get("status") !== "processing") return;
    tx.update(ref, {...scrub(), status: result.body.ok && !result.body.failed ? "complete" : "failed",
      resultStatus: result.status, processed: result.body.processed ?? 0, ignored: result.body.ignored ?? 0,
      failed: result.body.failed ?? 0, finishedAt: new Date()});
  }, {maxAttempts: 2});
  logger.info("Translation worker finished.", {reason: "translation_worker_finished", jobId, resultStatus: result.status,
    processed: result.body.processed ?? 0, failed: result.body.failed ?? 0});
}
