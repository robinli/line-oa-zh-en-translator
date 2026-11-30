import {buildReplyMessages} from "./line-messages.js";
import {remainingTimeout, withinTime} from "./translation-deadline.js";
import type {WebhookDependencies} from "./webhook.js";
import type {LineReplyObserver} from "./services.js";
import {ArchivePersistenceError, ArchiveRedactedError, captureArchiveEvent, type ArchiveEvent, type ReplyArchiveResult} from "./conversation-archive.js";
import {isGroupAudioMessageEvent, isGroupTextMessageEvent} from "./domain.js";
import {TRANSLATION_FAILURE_REPLY} from "./translation-failures.js";
import type {DevEventSession} from "./dev-event-operation.js";

export function archiveFailureDiagnostic(error: unknown): Record<string, unknown> {
  const code = (error as {code?: unknown} | null)?.code;
  return {cause: error instanceof ArchivePersistenceError ? error.reason : "archive_store_exception",
    ...(typeof code === "number" && Number.isSafeInteger(code) ? {errorCode: code} : {})};
}

// A failed source write never permits translation. A body-free notice can still use
// the durable operation fence and the same last-moment unsend check as ordinary replies.
export async function replyToArchiveFailure(event: unknown, dependencies: WebhookDependencies, existingSession?: DevEventSession): Promise<void> {
  if ((!isGroupTextMessageEvent(event) && !isGroupAudioMessageEvent(event)) || !event.replyToken) return;
  const bounded = <T>(run: () => Promise<T>) => withinTime(run, remainingTimeout(dependencies.deadlineAtMs, 2000));
  let session = existingSession;
  let stage = "safety_checks";
  try {
    const record = captureArchiveEvent(event);
    if (!record?.messageKey || !dependencies.eventOperationStore || !dependencies.archiveStore?.assertReplyAllowed) {
      dependencies.logger.error("Archive failure notice blocked.", {reason: "archive_failure_reply_blocked", stage, cause: "safety_checks_unavailable"});
      return;
    }
    stage = "claim";
    session ??= (await bounded(() => dependencies.eventOperationStore!.claim(event))) ?? undefined;
    if (!session) {
      dependencies.logger.info("Archive failure notice already claimed.", {reason: "archive_failure_reply_duplicate"});
      return;
    }
    if (session.deliveryStatus !== "not_attempted") {
      dependencies.logger.error("Archive failure notice blocked.", {reason: "archive_failure_reply_blocked", operationId: session.operationId, cause: "delivery_already_attempted"});
      return;
    }
    if (dependencies.deadlineAtMs !== undefined) session.setDeadline(dependencies.deadlineAtMs);
    session.telemetry.reason = "archive_store_error";
    session.telemetry.failureStage = "archive";
    await session.translation("service_error");
    stage = "delivery";
    await session.deliver(async () => {
      await bounded(() => dependencies.archiveStore!.assertReplyAllowed!(record));
      await dependencies.replier.replyText(event.replyToken, TRANSLATION_FAILURE_REPLY, undefined, dependencies.deadlineAtMs);
    }, "service_error");
    dependencies.logger.info("Archive failure notice delivered.", {reason: "archive_failure_reply_sent", operationId: session.operationId});
  } catch (error) {
    if (error instanceof ArchiveRedactedError) {
      dependencies.logger.info("Archive failure notice suppressed for an unsent message.", {reason: "archive_failure_reply_redacted"});
    } else {
      dependencies.logger.error("Archive failure notice unavailable.", {reason: "archive_failure_reply_error", stage, ...archiveFailureDiagnostic(error)});
    }
  } finally {
    if (session && !existingSession) {
      try {await bounded(() => session!.complete());}
      catch {dependencies.logger.error("Archive failure notice completion unavailable.", {reason: "operation_completion_error", operationId: session.operationId});}
    }
  }
}

export function archiveEventDependencies(dependencies: WebhookDependencies, record: ArchiveEvent): WebhookDependencies {
  const store = dependencies.archiveStore!;
  const bounded = <T>(run: () => Promise<T>) => withinTime(run, remainingTimeout(dependencies.deadlineAtMs, 2000));
  let attempt = 0;
  return {...dependencies, replier: {
    replyText: async (token, text, context, deadlineAtMs) => {
      type Attempt = {attempt: number; messages: readonly unknown[]; replyId: string | null; result?: ReplyArchiveResult};
      const attempts: Attempt[] = [];
      let pending: Attempt | null = null;
      const observer: LineReplyObserver = {
        prepare: async messages => {
          const current = {attempt: attempt++, messages: structuredClone(messages), replyId: null as string | null};
          try {
            if (store.assertReplyAllowed) await bounded(() => store.assertReplyAllowed!(record));
            else current.replyId = await bounded(() => store.prepareReply(record, current.attempt, current.messages));
            pending = current; attempts.push(current);
          }
          catch (error) {if (error instanceof Error && error.name === "ArchiveRedactedError") throw error; throw new ArchivePersistenceError();}
        },
        complete: async result => {
          const current = pending; pending = null;
          if (!current) return;
          current.result = structuredClone(result);
        },
      };
      try {
        if (dependencies.replier.supportsReplyObserver) {
          await dependencies.replier.replyText(token, text, context, deadlineAtMs, observer);
        } else {
          await observer.prepare(buildReplyMessages(text, context?.mentions));
          try {
            if (deadlineAtMs !== undefined) await dependencies.replier.replyText(token, text, context, deadlineAtMs);
            else if (context) await dependencies.replier.replyText(token, text, context);
            else await dependencies.replier.replyText(token, text);
            await observer.complete({status: "accepted"});
          } catch (error) {await observer.complete({status: "unknown"}); throw error;}
        }
      } finally {
        // All LINE attempts, including the definite-400 plain fallback, precede optional history writes.
        for (const current of attempts) {
          if (!current.result) continue;
          try {
            const id = current.replyId ?? await bounded(() => store.prepareReply(record, current.attempt, current.messages));
            await bounded(() => store.finishReply(id, current.result!));
          } catch {dependencies.logger.error("Conversation reply result unavailable.", {reason: "archive_reply_store_error", archiveEventId: record.id});}
        }
      }
    },
  }};
}
