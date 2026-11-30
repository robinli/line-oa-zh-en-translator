import {copySolReviewRecord, type SolReviewRecord, type SolStage} from "./sol-review-types.js";
import {DevEventSession, initialOperation, operationData, type DevEventOperation, type DevEventOperationStore,
  type OperationOwner, type OperationTelemetry} from "./dev-event-operation.js";
import {assertOperationOwner, completionTelemetry} from "./dev-event-operation-store.js";
import {captureArchiveEvent, ArchivePersistenceError, ArchiveRedactedError, type ArchiveEvent} from "./conversation-archive.js";
import {remainingTimeout, withinTime} from "./translation-deadline.js";
import type {WebhookDependencies} from "./webhook.js";
import type {ConversationSettingsStore} from "./services.js";
import type {NmtBudgetCategory} from "./nmt-budget.js";

export class DatabaseWritesPausedError extends Error {
  constructor() {super("Database writes are paused for a diagnostic test."); this.name = "DatabaseWritesPausedError";}
}

// Temporary diagnostic control only: no Firestore object, persistence, takeover or eviction.
// Deduplication is limited to this live instance and is lost on restart or scale-out.
export class PausedDatabaseOperationStore implements DevEventOperationStore {
  private readonly rows = new Map<string, DevEventOperation>();
  private readonly redactedMessages = new Set<string>();
  private redactionCapacityExhausted = false;
  constructor(private readonly capacity = 5000, private readonly revision: string | null = null) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0) throw new RangeError("invalid_paused_operation_capacity");
  }
  async claim(event: unknown): Promise<DevEventSession | null> {
    if (this.redactionCapacityExhausted) throw new ArchivePersistenceError("archive_memory_capacity_reached");
    if ((event as {type?: unknown} | null)?.type === "unsend") {
      const unsent = captureArchiveEvent(event);
      if (unsent?.messageKey && !this.redactedMessages.has(unsent.messageKey)) {
        if (this.redactedMessages.size >= this.capacity) {
          // Keep a constant-sized fail-closed state rather than dropping a tombstone
          // and accidentally releasing an in-flight reply for the newly unsent message.
          this.redactionCapacityExhausted = true;
          throw new ArchivePersistenceError("archive_memory_capacity_reached");
        }
        this.redactedMessages.add(unsent.messageKey);
      }
    }
    const record = initialOperation(event, this.revision);
    if (this.rows.has(record.operationId)) return null;
    if (this.rows.size >= this.capacity) throw new Error("paused_operation_capacity_reached");
    this.rows.set(record.operationId, operationData(record));
    return new DevEventSession(this, record, record);
  }
  assertReplyAllowed(record: ArchiveEvent): void {
    if (this.redactionCapacityExhausted) throw new ArchivePersistenceError("archive_memory_capacity_reached");
    if (record.redacted || record.messageKey && this.redactedMessages.has(record.messageKey)) throw new ArchiveRedactedError();
  }
  async reserveProvider(owner: OperationOwner, _category: NmtBudgetCategory, characters: number, telemetry: OperationTelemetry): Promise<void> {
    const record = assertOperationOwner(this.rows.get(owner.operationId), owner);
    if (!Number.isSafeInteger(characters) || characters <= 0 || characters > 30000) throw new Error("invalid_provider_reservation");
    if (record.providerStatus !== "not_started" || record.deliveryStatus !== "not_attempted") throw new Error("operation_provider_already_started");
    this.rows.set(owner.operationId, operationData({...record, providerStatus: "provider_started", telemetry}));
  }
  async beginSolStage(owner: OperationOwner, stage: SolStage, telemetry: OperationTelemetry): Promise<void> {
    const record = assertOperationOwner(this.rows.get(owner.operationId), owner);
    if (record.deliveryStatus !== "not_attempted" || (record.telemetry.solReview?.[stage].status ?? "not_started") !== "not_started" || telemetry.solReview?.[stage].status !== "started") throw new Error("sol_stage_already_started");
    this.rows.set(owner.operationId, operationData({...record, telemetry: completionTelemetry(record, telemetry)}));
  }
  async confirmSolStage(owner: OperationOwner, expected: SolReviewRecord): Promise<boolean> {
    const record = assertOperationOwner(this.rows.get(owner.operationId), owner);
    return record.deliveryStatus === "not_attempted" && Boolean(record.telemetry.solReview) &&
      JSON.stringify(copySolReviewRecord(record.telemetry.solReview!)) === JSON.stringify(copySolReviewRecord(expected));
  }
  async startDelivery(owner: OperationOwner, status: DevEventOperation["translationStatus"]): Promise<void> {
    const record = assertOperationOwner(this.rows.get(owner.operationId), owner);
    if (record.deliveryStatus !== "not_attempted") throw new Error("operation_delivery_already_started");
    this.rows.set(owner.operationId, operationData({...record, translationStatus: status, deliveryStatus: "delivery_started"}));
  }
  async update(owner: OperationOwner, patch: Parameters<DevEventOperationStore["update"]>[1], telemetry: OperationTelemetry): Promise<void> {
    const record = assertOperationOwner(this.rows.get(owner.operationId), owner);
    if (patch.deliveryStatus === "delivery_started" && record.deliveryStatus !== "not_attempted") throw new Error("operation_delivery_already_started");
    this.rows.set(owner.operationId, operationData({...record, ...patch, telemetry: completionTelemetry(record, telemetry)}));
  }
}

export function readOnlyConversationSettings(store: ConversationSettingsStore): ConversationSettingsStore {
  const blocked = async () => {throw new DatabaseWritesPausedError();};
  return {getSettings: id => store.getSettings(id), setModeAndEnabled: blocked,
    setTextTranslationEnabled: blocked, setAudioTranscriptionEnabled: blocked};
}

export async function pausedDatabaseReplyGuard(event: unknown, dependencies: WebhookDependencies): Promise<WebhookDependencies> {
  const record = captureArchiveEvent(event), guard = dependencies.readOnlyArchive;
  if (!record || !guard?.assertReplyAllowed) return dependencies;
  try {await withinTime(() => guard.assertReplyAllowed!(record), remainingTimeout(dependencies.deadlineAtMs, 2000));}
  catch (error) {if (error instanceof Error && error.name === "ArchiveRedactedError") throw error; throw new ArchivePersistenceError();}
  const replier = dependencies.replier;
  return {...dependencies, replier: {supportsReplyObserver: replier.supportsReplyObserver,
    replyText: async (...args) => {
      try {await withinTime(() => guard.assertReplyAllowed!(record), remainingTimeout(dependencies.deadlineAtMs, 2000));}
      catch (error) {if (error instanceof Error && error.name === "ArchiveRedactedError") throw error; throw new ArchivePersistenceError();}
      await replier.replyText(...args);
    }}};
}
