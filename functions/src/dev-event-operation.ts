import {remainingTimeout, withinTime, assertDeadlineActive} from "./translation-deadline.js";
import {copySolReviewRecord, type SolReviewRecord, type SolStage} from "./sol-review-types.js";
import {createHash, randomUUID} from "node:crypto";
import type {NmtBudgetCategory} from "./nmt-budget.js";
import type {NmtRequestProfile} from "./nmt-request-profile.js";
import type {ControlledNmtRequest} from "./nmt-isolation.js";

export const DEV_OPERATIONS_COLLECTION = "lineDevEventOperations";
export const DEV_OPERATION_VERSION = "dev-operation-a1";
export type ProviderStatus = "not_started" | "provider_started" | "provider_succeeded" | "service_error" | "provider_unknown";
export type DeliveryStatus = "not_attempted" | "delivery_started" | "sent" | "delivery_unknown";
export interface OperationTelemetry {
  solReview?: SolReviewRecord;
  origin: "runtime"; revision: string | null; adapterVersion: string | null; protectionVersion: string | null; pricingVersion: string;
  requestProfile?: string | null; validationScope?: "literal-integrity" | null; semanticEvaluation?: "not_evaluated" | null;
  engine: string | null; sourceLanguageCode: string | null; targetLanguageCode: string | null; glossary: string | null;
  apiCalled: boolean | "unknown"; sourceCharacters: number; reservedCharacters: number; wireCharacters: number;
  primaryTextWire: number; primaryMarkup: number; auxiliaryWire: number; outputCharacters: number;
  protectedCounts: Record<string, number>; reason: string | null; failureStage: string | null; durations: Record<string, number>;
}
export interface DevEventOperation {
  schemaVersion: 1; version: typeof DEV_OPERATION_VERSION; operationId: string; groupKey: string | null;
  deduplication: "available" | "unavailable"; ownerAttempt: string; fence: 1;
  claimedAt: string; updatedAt: string; completedAt: string | null;
  providerStatus: ProviderStatus; translationStatus: "pending" | "skipped" | "validated" | "quality_rejected" | "service_error";
  deliveryStatus: DeliveryStatus; telemetry: OperationTelemetry;
}
export interface OperationOwner {operationId: string; ownerAttempt: string; fence: 1}
export interface DevEventOperationStore {
  startDelivery?(owner: OperationOwner, status: DevEventOperation["translationStatus"]): Promise<void>;
  beginSolStage?(owner: OperationOwner, stage: SolStage, telemetry: OperationTelemetry): Promise<void>;
  confirmSolStage?(owner: OperationOwner, record: SolReviewRecord): Promise<boolean>;
  claim(event: unknown): Promise<DevEventSession | null>;
  reserveProvider(owner: OperationOwner, category: NmtBudgetCategory, characters: number, telemetry: OperationTelemetry): Promise<void>;
  update(owner: OperationOwner, patch: Partial<Pick<DevEventOperation, "providerStatus" | "translationStatus" | "deliveryStatus" | "completedAt">>, telemetry: OperationTelemetry): Promise<void>;
}
export function operationIdentity(event: unknown): {operationId: string; groupKey: string | null; deduplication: "available" | "unavailable"; sourceCharacters: number} {
  const value = event as {webhookEventId?: unknown; source?: {type?: string; groupId?: unknown}; message?: {id?: unknown; text?: unknown}} | null;
  const group = value?.source?.type === "group" && typeof value.source.groupId === "string" && value.source.groupId ? value.source.groupId : null;
  const id = typeof value?.webhookEventId === "string" && value.webhookEventId ? ["event", value.webhookEventId]
    : group && typeof value?.message?.id === "string" && value.message.id ? ["message", group, value.message.id] : null;
  const hash = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return {operationId: id ? hash(id) : randomUUID(), groupKey: group ? hash([group]) : null,
    deduplication: id ? "available" : "unavailable", sourceCharacters: typeof value?.message?.text === "string" ? [...value.message.text].length : 0};
}
export function initialOperation(event: unknown, revision: string | null = null): DevEventOperation {
  const now = new Date().toISOString();
  const {sourceCharacters, ...identity} = operationIdentity(event);
  return {schemaVersion: 1, version: DEV_OPERATION_VERSION, ...identity, ownerAttempt: randomUUID(), fence: 1,
    claimedAt: now, updatedAt: now, completedAt: null, providerStatus: "not_started", translationStatus: "pending", deliveryStatus: "not_attempted",
    telemetry: {origin: "runtime", revision, adapterVersion: null, protectionVersion: null, pricingVersion: "google-nmt-usd20-per-million-20260930",
      requestProfile: null, validationScope: null, semanticEvaluation: null,
      engine: null, sourceLanguageCode: null, targetLanguageCode: null, glossary: null, apiCalled: false,
      sourceCharacters, reservedCharacters: 0, wireCharacters: 0, primaryTextWire: 0, primaryMarkup: 0, auxiliaryWire: 0, outputCharacters: 0,
      protectedCounts: {}, reason: null, failureStage: null, durations: {}}};
}
// Only fixed schema fields are persisted. Neither event bodies nor arbitrary callback/error objects enter the store.
export function operationData(record: DevEventOperation): DevEventOperation {
  const {schemaVersion, version, operationId, groupKey, deduplication, ownerAttempt, fence, claimedAt, updatedAt, completedAt,
    providerStatus, translationStatus, deliveryStatus} = record;
  const t = record.telemetry;
  return {schemaVersion, version, operationId, groupKey, deduplication, ownerAttempt, fence, claimedAt, updatedAt, completedAt,
    providerStatus, translationStatus, deliveryStatus, telemetry: {...(t.solReview ? {solReview: copySolReviewRecord(t.solReview)} : {}), origin: t.origin, revision: t.revision, adapterVersion: t.adapterVersion,
      protectionVersion: t.protectionVersion, pricingVersion: t.pricingVersion, requestProfile: t.requestProfile ?? null,
      validationScope: t.validationScope === "literal-integrity" ? t.validationScope : null,
      semanticEvaluation: t.semanticEvaluation === "not_evaluated" ? t.semanticEvaluation : null, engine: t.engine, sourceLanguageCode: t.sourceLanguageCode,
      targetLanguageCode: t.targetLanguageCode, glossary: t.glossary, apiCalled: t.apiCalled, sourceCharacters: t.sourceCharacters,
      reservedCharacters: t.reservedCharacters, wireCharacters: t.wireCharacters, primaryTextWire: t.primaryTextWire,
      primaryMarkup: t.primaryMarkup, auxiliaryWire: t.auxiliaryWire, outputCharacters: t.outputCharacters, protectedCounts: {...t.protectedCounts}, reason: t.reason,
      failureStage: t.failureStage, durations: {...t.durations}}};
}
export class DevEventSession {
  public readonly telemetry: OperationTelemetry;
  public providerStatus: ProviderStatus = "not_started";
  public deliveryStatus: DeliveryStatus = "not_attempted";
  public translationStatus: DevEventOperation["translationStatus"] = "pending";
  private readonly started: number;
  private readonly store: DevEventOperationStore;
  private deadlineAtMs?: number;
  private readonly attemptedSolStages = new Set<SolStage>();
  public setDeadline(deadlineAtMs: number): void {this.deadlineAtMs = deadlineAtMs;}
  private control<T>(run: () => Promise<T>): Promise<T> {
    return this.deadlineAtMs === undefined ? run() : withinTime(run, remainingTimeout(this.deadlineAtMs, 2000));
  }
  public constructor(store: DevEventOperationStore, public readonly owner: OperationOwner, record: DevEventOperation) {
    this.store = {
      claim: event => store.claim(event),
      reserveProvider: (...args) => {const frozen = structuredClone(args); return this.control(() => store.reserveProvider(...frozen));},
      update: (...args) => {const frozen = structuredClone(args); return this.control(() => store.update(...frozen));},
      ...(store.startDelivery ? {startDelivery: (owner: OperationOwner, status: DevEventOperation["translationStatus"]) =>
        this.control(() => store.startDelivery!(structuredClone(owner), status))} : {}),
      ...(store.beginSolStage ? {beginSolStage: (...args: Parameters<NonNullable<DevEventOperationStore["beginSolStage"]>>) =>
        {const frozen = structuredClone(args); return this.control(() => store.beginSolStage!(...frozen));}} : {}),
      ...(store.confirmSolStage ? {confirmSolStage: (owner: OperationOwner, record: SolReviewRecord) =>
        withinTime(() => store.confirmSolStage!(structuredClone(owner), copySolReviewRecord(record)), remainingTimeout(this.deadlineAtMs, 1000))} : {}),
    };
    this.started = Date.parse(record.claimedAt);
    this.telemetry = structuredClone(record.telemetry);
  }
  public get operationId(): string {return this.owner.operationId;}
  public duration(stage: string, elapsed: number): void {assertDeadlineActive(); this.telemetry.durations[stage] = (this.telemetry.durations[stage] ?? 0) + Math.max(0, elapsed);}
  public async timed<T>(stage: string, run: () => Promise<T>): Promise<T> {const start = Date.now(); try {const result = await run(); assertDeadlineActive(); return result;} finally {try {this.duration(stage, Date.now() - start);} catch { /* Revoked continuations cannot change metadata. */ }}}
  public prepare(request: ControlledNmtRequest, profile: NmtRequestProfile = "legacy-glossary"): void {
    const direct = profile !== "legacy-glossary" && request.sourceLanguageCode !== "vi" && request.targetLanguageCode !== "vi";
    const contents = request.contents, primary = !direct && request.glossaryConfig ? contents[0] ?? "" : contents.join("");
    const markup = request.mimeType === "text/html" ? [...primary.matchAll(/<[^>]*>/gu)].reduce((sum, item) => sum + [...item[0]].length, 0) : 0;
    Object.assign(this.telemetry, {requestProfile: direct ? profile : request.sourceLanguageCode === "vi" || request.targetLanguageCode === "vi" ? "vietnamese-nmt-literal" : profile,
      engine: direct ? "nmt-direct" : request.glossaryConfig ? "nmt-glossary" : "general/nmt", sourceLanguageCode: request.sourceLanguageCode,
      targetLanguageCode: request.targetLanguageCode, glossary: request.glossaryConfig?.glossary ?? null,
      wireCharacters: contents.reduce((sum, item) => sum + [...item].length, 0), primaryTextWire: [...primary].length - markup,
      primaryMarkup: markup, auxiliaryWire: !direct && request.glossaryConfig ? contents.slice(1).reduce((sum, item) => sum + [...item].length, 0) : 0});
  }
  public async reserveProvider(category: NmtBudgetCategory, characters: number): Promise<void> {
    const next = {...this.telemetry, reservedCharacters: characters, apiCalled: "unknown" as const};
    await this.timed("ledger", () => this.store.reserveProvider(this.owner, category, characters, next));
    Object.assign(this.telemetry, next); this.providerStatus = "provider_started";
  }
  public async providerFinished(outputCharacters: number): Promise<void> {
    Object.assign(this.telemetry, {apiCalled: true, outputCharacters});
    // Completion metadata is buffered until after the LINE attempt.
    this.providerStatus = "provider_succeeded";
  }
  public async providerServiceError(): Promise<void> {
    this.telemetry.apiCalled = true; this.providerStatus = "service_error";
  }
  public async providerUnknown(): Promise<void> {
    this.telemetry.apiCalled = "unknown"; this.providerStatus = "provider_unknown";
  }
  public async beginSolStage(stage: SolStage, record: SolReviewRecord): Promise<void> {
    if (!this.store.beginSolStage) throw new Error("sol_stage_store_unavailable");
    if (this.attemptedSolStages.has(stage)) throw new Error("sol_stage_already_started");
    this.attemptedSolStages.add(stage);
    this.telemetry.solReview = copySolReviewRecord(record);
    try {await this.store.beginSolStage(this.owner, stage, this.telemetry);}
    catch (error) {if (!await this.confirmSolStage(record)) throw error;}
  }
  public async finishSolStage(_stage: SolStage, record: SolReviewRecord): Promise<void> {
    assertDeadlineActive();
    this.telemetry.solReview = copySolReviewRecord(record);
  }
  private async confirmSolStage(record: SolReviewRecord): Promise<boolean> {
    // Reconcile only this live owner's exact write. Never resume a redelivery or call a model twice.
    try {return await this.store.confirmSolStage?.(this.owner, record) === true;} catch {return false;}
  }
  public async translation(status: DevEventOperation["translationStatus"]): Promise<void> {assertDeadlineActive(); this.translationStatus = status;}
  public async deliver(run: () => Promise<void>, status: DevEventOperation["translationStatus"] = this.translationStatus): Promise<void> {
    // Preserve the known result in the buffered summary even if the delivery fence fails.
    this.translationStatus = status;
    try {
      if (this.store.startDelivery) await this.store.startDelivery(this.owner, status);
      else await this.store.update(this.owner, {deliveryStatus: "delivery_started", translationStatus: status}, this.telemetry);
    }
    catch (error) {this.telemetry.failureStage = "delivery_start"; this.telemetry.reason = "operation_store_error"; throw error;}
    this.deliveryStatus = "delivery_started";
    try {await this.timed("line", () => this.deadlineAtMs === undefined ? run() : withinTime(run, remainingTimeout(this.deadlineAtMs)));} catch (error) {
      this.deliveryStatus = "delivery_unknown"; this.telemetry.failureStage = "line"; this.telemetry.reason = "line_reply_error";
      throw error;
    }
    this.deliveryStatus = "sent";
    // Persist all completion metadata in complete(), after LINE has accepted the reply.
  }
  public async complete(): Promise<void> {
    this.duration("total", Date.now() - this.started);
    await this.store.update(this.owner, {completedAt: new Date().toISOString(), translationStatus: this.translationStatus,
      ...(this.providerStatus === "not_started" ? {} : {providerStatus: this.providerStatus}),
      ...(this.deliveryStatus === "not_attempted" ? {} : {deliveryStatus: this.deliveryStatus})}, this.telemetry);
  }
}
