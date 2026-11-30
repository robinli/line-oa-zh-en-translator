import {withinTime, remainingTimeout, assertDeadlineActive} from "./translation-deadline.js";
import type {WebhookDependencies} from "./webhook.js";
import type {QualityCompletion, QualityConfig, QualityOriginal} from "./translation-quality-store.js";
import {isQualityGroupId, qualityGroupName} from "./translation-quality-store.js";
import {safeEventFailureDiagnostic} from "./webhook-diagnostics.js";

export interface QualityTrace extends QualityCompletion {}
export async function qualityOperation<T>(operation: () => Promise<T>, dependencies: WebhookDependencies, eventId?: string): Promise<T | undefined> {
  try {
    return await withinTime(operation, remainingTimeout(dependencies.solReviewEnabled ? dependencies.deadlineAtMs : undefined, 1500));
  } catch (error) {
    dependencies.logger.error("Translation quality storage unavailable.", {reason: "quality_store_error", webhookEventId: eventId ?? null,
      ...safeEventFailureDiagnostic(error, dependencies.receivedAtMs, dependencies.deadlineAtMs)});
    return undefined;
  }
}
export function captureQualityOriginal(event: unknown, config: QualityConfig, now = new Date(), onMissingId?: (groupId: string) => void): QualityOriginal | null {
  if (!event || typeof event !== "object") return null;
  const value = event as Record<string, unknown>;
  const source = value.source as Record<string, unknown> | undefined;
  const message = value.message as Record<string, unknown> | undefined;
  if (value.type !== "message" || source?.type !== "group" || typeof source.groupId !== "string" || !message || typeof message.type !== "string") return null;
  if (!isQualityGroupId(source.groupId)) return null;
  const group = config.groups.find(item => item.id === source.groupId) ?? {id: source.groupId, name: qualityGroupName(source.groupId)};
  const eventId = typeof value.webhookEventId === "string" && value.webhookEventId ? value.webhookEventId : null;
  const messageId = typeof message.id === "string" && message.id ? message.id : null;
  if (!eventId && !messageId) {onMissingId?.(group.id); return null;}
  return {groupId: group.id, groupName: group.name, senderUserId: typeof source.userId === "string" ? source.userId : null,
    webhookEventId: eventId, messageId, messageType: message.type, quotedMessageId: typeof message.quotedMessageId === "string" ? message.quotedMessageId : null,
    sourceText: message.type === "text" && typeof message.text === "string" ? message.text : null,
    eventTime: typeof value.timestamp === "number" && Number.isFinite(value.timestamp) && Math.abs(value.timestamp) <= 8640000000000000 ? new Date(value.timestamp) : now, recordedAt: now};
}
export function traceQualityDependencies(dependencies: WebhookDependencies, trace: QualityTrace): WebhookDependencies {
  return {...dependencies, qualityTrace: trace,
    settingsStore: {
      getSettings: async id => {const settings = await dependencies.settingsStore.getSettings(id); assertDeadlineActive(); trace.translationMode = settings.translationMode; return settings;},
      setModeAndEnabled: async (id, mode, by) => {await dependencies.settingsStore.setModeAndEnabled(id, mode, by); assertDeadlineActive(); trace.translationMode = mode;},
      setAudioTranscriptionEnabled: (...args) => dependencies.settingsStore.setAudioTranscriptionEnabled(...args),
      setTextTranslationEnabled: (...args) => dependencies.settingsStore.setTextTranslationEnabled(...args),
    },
    replier: {supportsReplyObserver: dependencies.replier.supportsReplyObserver, replyText: async (token, text, context, deadlineAtMs, observer) => {
      trace.replyText = text;
      if (trace.outcome === "ignored") trace.outcome = "skipped";
      try {
        // Preserve argument arity for existing repliers and their tests.
        if (observer) await dependencies.replier.replyText(token, text, context, deadlineAtMs, observer);
        else if (deadlineAtMs !== undefined) await dependencies.replier.replyText(token, text, context, deadlineAtMs);
        else if (context) await dependencies.replier.replyText(token, text, context);
        else await dependencies.replier.replyText(token, text);
        assertDeadlineActive(); trace.deliveryStatus = "sent";
      } catch (error) {assertDeadlineActive(); trace.deliveryStatus = "failed"; trace.reason ??= "line_reply_error"; throw error;}
    }},
  };
}
