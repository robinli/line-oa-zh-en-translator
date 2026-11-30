import {SolResponsesClient} from "./sol-responses-client.js";
import {onDocumentCreated} from "firebase-functions/v2/firestore";
import {FirestoreConversationArchiveStore} from "./conversation-archive-store.js";
import {ARCHIVE_JOBS} from "./conversation-archive.js";
import {processArchiveJob, LineArchiveContentSource, GoogleArchiveObjectStore} from "./conversation-archive-worker.js";
import {copySolReviewRecord, type SolReviewRecord, type SolStage} from "./sol-review-types.js";
import type {NmtContentObserver} from "./nmt-content-capture.js";
import {resolveNmtRuntimeProfile, type NmtRequestProfile} from "./nmt-request-profile.js";
import {FirestoreDevEventOperationStore} from "./dev-event-operation-store.js";
import type {DevEventSession} from "./dev-event-operation.js";
import {FirestoreTranslationQualityStore} from "./translation-quality-store.js";
import {FirestoreTranslationFailureStore} from "./translation-failure-store.js";
import {ControlledNmtClient, AuthenticatedNmtTransport} from "./nmt-controlled-client.js";
import {FirestoreNmtBudget} from "./nmt-budget.js";
import {NMT_TEST_PROJECT, NMT_RUNTIME_ACCOUNT, NMT_GLOSSARIES} from "./nmt-isolation.js";
import {ProductionNmtClient} from "./production-nmt-client.js";
import {PRODUCTION_PROJECT, PRODUCTION_RUNTIME_ACCOUNT, isSupportedRuntimeProject} from "./production-target.js";
import {logger} from "firebase-functions";
import {defineBoolean, defineInt, defineSecret, defineString, projectID} from "firebase-functions/params";
import {onRequest} from "firebase-functions/v2/https";
import {getApps, initializeApp} from "firebase-admin/app";
import {getFirestore} from "firebase-admin/firestore";
import {
  FirestoreConversationSettingsStore,
  GoogleCloudSpeechTranscriber,
  LineMessagingApiReplier,
  LineMessagingApiContentLoader,
} from "./services.js";
import {processLineWebhook, type WebhookDependencies} from "./webhook.js";
import {enqueueTranslation, processTranslationJob, TRANSLATION_JOBS} from "./translation-queue.js";
import {createTranslationProgramRouter} from "./translation-program.js";
import {createTranslator, createVietnameseTranslator} from "./translator-factory.js";
import {firestoreDictionaryStore} from "./dictionary-store.js";
import {parseMentionAliases, type MentionAlias} from "./mentions.js";
import {observeWebhookLifecycle} from "./webhook-diagnostics.js";
import {PausedDatabaseOperationStore, readOnlyConversationSettings} from "./database-write-pause.js";

const openaiApiKey = defineSecret("OPENAI_API_KEY");
const solReviewEnabled = defineBoolean("SOL_REVIEW_ENABLED", {default: false});
const conversationArchiveEnabled = defineBoolean("CONVERSATION_ARCHIVE_ENABLED", {default: false});
const asyncTranslationEnabled = defineBoolean("ASYNC_TRANSLATION_ENABLED", {default: false});
const databaseWritesPaused = defineBoolean("DB_WRITES_PAUSED", {default: false});
const lineChannelSecret = defineSecret("LINE_CHANNEL_SECRET");
const lineChannelAccessToken = defineSecret("LINE_CHANNEL_ACCESS_TOKEN");
const lineOwnerUserId = defineSecret("LINE_OWNER_USER_ID");
const maxMessageLength = defineInt("MAX_MESSAGE_LENGTH", {default: 2_000});
const maxAudioDurationMs = defineInt("MAX_AUDIO_DURATION_MS", {default: 59_000});
const maxAudioBytes = defineInt("MAX_AUDIO_BYTES", {default: 10_000_000});

const mentionAliases = defineString("LINE_MENTION_ALIASES_JSON", {default: "[]"});

const translationEngine = defineString("TRANSLATION_ENGINE", {default: "business"});
const nmtRequestProfile = defineString("NMT_REQUEST_PROFILE", {default: "legacy-glossary"});
const translationModel = defineString("TRANSLATION_MODEL", {default: "gemini-3.5-flash"});
const translationLocation = defineString("TRANSLATION_LOCATION", {default: "global"});
const translationLlmLocation = defineString("TRANSLATION_LLM_LOCATION", {default: "us-central1"});
const translationLlmGlossaryZhEn = defineString("TRANSLATION_LLM_GLOSSARY_ZH_EN", {default: "trade-zh-en-v8"});
const translationLlmGlossaryEnZh = defineString("TRANSLATION_LLM_GLOSSARY_EN_ZH", {default: "trade-en-zh-v8"});

const runtimeServiceAccount = defineString("TEST_RUNTIME_SERVICE_ACCOUNT", {default: NMT_RUNTIME_ACCOUNT});

const firebaseApp = getApps()[0] ?? initializeApp();
const dictionaryStore = firestoreDictionaryStore(getFirestore(firebaseApp));
const translationFailureStore = new FirestoreTranslationFailureStore(getFirestore(firebaseApp));
const conversationSettingsStore = new FirestoreConversationSettingsStore(getFirestore(firebaseApp));
const pausedOperationStore = new PausedDatabaseOperationStore(5000, process.env.K_REVISION ?? null);

function controlledClient(session?: DevEventSession, profile: NmtRequestProfile = "legacy-glossary", observer?: NmtContentObserver) {
  if (projectID.value() === PRODUCTION_PROJECT) {
    if (runtimeServiceAccount.value() !== PRODUCTION_RUNTIME_ACCOUNT || !session || !["nmt-direct-v1", "legacy-glossary"].includes(profile)) throw new Error("Production runtime target mismatch");
    return new ProductionNmtClient(session, profile, observer);
  }
  if (projectID.value() !== NMT_TEST_PROJECT || runtimeServiceAccount.value() !== NMT_RUNTIME_ACCOUNT) throw new Error("Isolated NMT runtime target mismatch");
  const transport = new AuthenticatedNmtTransport(undefined, observer);
  return new ControlledNmtClient(transport, new FirestoreNmtBudget(getFirestore(firebaseApp), NMT_TEST_PROJECT), "manual", (deadlineAtMs) => transport.identity(deadlineAtMs), true, session, profile);
}

function solReviewConfiguration(session: DevEventSession) {
  let previousStage = "";
  return {client: new SolResponsesClient(openaiApiKey.value()),
    stages: {begin: (stage: SolStage, record: SolReviewRecord) => session.beginSolStage(stage, record),
      finish: (stage: SolStage, record: SolReviewRecord) => session.finishSolStage(stage, record)},
    onRecord: (record: SolReviewRecord) => {
      session.telemetry.solReview = copySolReviewRecord(record);
      if (record.finalSource) {session.telemetry.reason = null; session.telemetry.failureStage = null;}
      const stage = [record.nmtCheck, record.review.status, record.rewrite.status, record.verdict, record.finalSource].join(":");
      if (stage !== previousStage) {
        previousStage = stage;
        logger.info("Sol processing stage observed.", {reason: "sol_stage_observed", operationId: session.operationId,
          nmtCheck: record.nmtCheck, reviewStatus: record.review.status, rewriteStatus: record.rewrite.status,
          verdict: record.verdict, finalSource: record.finalSource});
      }
    }};
}

const eventTranslationProgram = (session: DevEventSession, observer?: NmtContentObserver) => createTranslationProgramRouter(() => {
  let aliases: MentionAlias[] = [];
  try { aliases = parseMentionAliases(mentionAliases.value()); } catch {
    logger.warn("LINE mention aliases are disabled because configuration is invalid.");
  }
  const profile = resolveNmtRuntimeProfile(translationEngine.value(), nmtRequestProfile.value());
  if (projectID.value() === PRODUCTION_PROJECT && profile !== "nmt-direct-v1") throw new Error("Production requires fixed NMT without glossary");
  const client = controlledClient(session, profile, observer);
  return {
    translator: createTranslator({
      engine: translationEngine.value(),
      projectId: projectID.value(),
      model: translationModel.value(),
      location: translationLocation.value(),
      protectedNames: "", dictionary: dictionaryStore,
      nmtGlossary: {location: "us-central1",
        glossaryZhEn: "projects/" + NMT_TEST_PROJECT + "/locations/us-central1/glossaries/" + NMT_GLOSSARIES.zhEn,
        glossaryEnZh: "projects/" + NMT_TEST_PROJECT + "/locations/us-central1/glossaries/" + NMT_GLOSSARIES.enZh, client},
      ...(profile === "legacy-glossary" ? {} : {nmtDirect: {profile, client}}),
      ...(solReviewEnabled.value() ? {solReview: solReviewConfiguration(session)} : {}),
      onNmtDirectMetric: metric => {
        Object.assign(session.telemetry, {engine: metric.engine, adapterVersion: metric.adapterVersion,
          protectionVersion: metric.protectionVersion, requestProfile: metric.profile,
          validationScope: metric.validationScope, semanticEvaluation: metric.semanticEvaluation, protectedCounts: metric.protectedCounts});
        session.duration("validation", Math.max(0, metric.elapsedMs - (session.telemetry.durations.identity ?? 0) - (session.telemetry.durations.ledger ?? 0) - (session.telemetry.durations.provider ?? 0)));
        if (metric.reason) {session.telemetry.reason = metric.reason; session.telemetry.failureStage = "validation";}
        if (metric.apiCalled === false) {session.telemetry.apiCalled = false; session.telemetry.outputCharacters = metric.outputCharacters;}
        logger.info("NMT direct request completed.", {operationId: session.operationId, ...metric});
      },
      onNmtMetric: metric => {
        session.telemetry.adapterVersion = metric.adapterVersion ?? "nmt-glossary-v21";
        session.telemetry.protectedCounts = metric.protectedCounts ?? {};
        session.telemetry.protectionVersion = "literal-code-20260929";
        session.duration("validation", Math.max(0, metric.elapsedMs - (session.telemetry.durations.identity ?? 0) - (session.telemetry.durations.ledger ?? 0) - (session.telemetry.durations.provider ?? 0)));
        if (metric.reason) {session.telemetry.reason = metric.reason; session.telemetry.failureStage = "validation";}
        // The client owns API certainty; a translator service error cannot imply a call.
        if (metric.apiCalled === false) {session.telemetry.apiCalled = false; session.telemetry.outputCharacters = metric.outputCharacters;}
        logger.info("NMT request completed.", {operationId: session.operationId, ...metric});
      },
      translationLlm: {
        location: translationLlmLocation.value(),
        glossaryZhEn: "projects/" + projectID.value() + "/locations/" + translationLlmLocation.value() + "/glossaries/" + translationLlmGlossaryZhEn.value(),
        glossaryEnZh: "projects/" + projectID.value() + "/locations/" + translationLlmLocation.value() + "/glossaries/" + translationLlmGlossaryEnZh.value(),
      },
      onTranslationMetric: metric => logger.info("Translation LLM request completed.", {...metric}),
      onValidationRetry: (reason) => logger.warn("Retrying trade translation validation.", {reason}),
    }),
    mentionAliases: aliases,
  };
}, () => createVietnameseTranslator({projectId: projectID.value(), client: controlledClient(session, "legacy-glossary", observer), dictionary: dictionaryStore,
  ...(solReviewEnabled.value() ? {solReview: solReviewConfiguration(session)} : {}), onMetric: metric => {
  session.telemetry.adapterVersion = metric.adapterVersion;
  session.telemetry.protectionVersion = "literal-code-20260929";
  if (session.providerStatus === "not_started") session.telemetry.outputCharacters = metric.outputCharacters;
  if (metric.outcome === "quality_rejected" && session.providerStatus === "provider_succeeded" && session.telemetry.failureStage !== "provider_completion") {session.telemetry.reason = "nmt_output_validation"; session.telemetry.failureStage = "validation";}
  session.duration("validation", Math.max(0, metric.elapsedMs - (session.telemetry.durations.identity ?? 0) - (session.telemetry.durations.ledger ?? 0) - (session.telemetry.durations.provider ?? 0)));
  logger.info("Vietnamese NMT request completed.", {operationId: session.operationId, ...metric});
}}));

function webhookDependencies(receivedAtMs: number): WebhookDependencies {
  const paused = databaseWritesPaused.value();
  const archive = conversationArchiveEnabled.value() ? new FirestoreConversationArchiveStore(getFirestore(firebaseApp), projectID.value()) : undefined;
  const quality = isSupportedRuntimeProject(projectID.value()) ? new FirestoreTranslationQualityStore(getFirestore(firebaseApp), {projectId: projectID.value(), revision: process.env.K_REVISION}) : undefined;
  if (paused) logger.warn("Firestore application writes paused for diagnostic testing.", {reason: "database_writes_paused", deduplication: "instance_memory_only"});
  return {
    receivedAtMs,
    databaseWritesPaused: paused,
    solReviewEnabled: solReviewEnabled.value(),
    ...(paused ? {readOnlyArchive: {assertReplyAllowed: async record => {
      pausedOperationStore.assertReplyAllowed(record);
      await archive?.assertReplyAllowed(record);
      pausedOperationStore.assertReplyAllowed(record);
    }}, readQuotedOriginal: quality?.getQuotedOriginal.bind(quality)} : {archiveStore: archive}),
    channelSecret: lineChannelSecret.value(),
    eventOperationStore: paused ? pausedOperationStore : new FirestoreDevEventOperationStore(getFirestore(firebaseApp), projectID.value(), process.env.K_REVISION ?? null),
    createEventTranslationProgram: eventTranslationProgram,
    transcriber: new GoogleCloudSpeechTranscriber(projectID.value()),
    audioContentLoader: new LineMessagingApiContentLoader(
      lineChannelAccessToken.value(),
    ),
    replier: new LineMessagingApiReplier(lineChannelAccessToken.value()),
    settingsStore: paused ? readOnlyConversationSettings(conversationSettingsStore) : conversationSettingsStore,
    failureStore: paused ? {save: async () => {}} : translationFailureStore,
    qualityStore: paused ? undefined : quality,
    qualityMetadata: (mode, source) => ({engine: mode === "zh-vi" ? "general/nmt" : translationEngine.value(),
      glossary: mode === "zh-vi" || !source || translationEngine.value() === "nmt-direct" && nmtRequestProfile.value() === "nmt-direct-v1" ? null : source === "zh-TW" ? NMT_GLOSSARIES.zhEn : NMT_GLOSSARIES.enZh,
      revision: process.env.K_REVISION ?? null}),
    ownerUserId: lineOwnerUserId.value(),
    logger,
    maxMessageLength: maxMessageLength.value(),
    maxAudioDurationMs: maxAudioDurationMs.value(),
    maxAudioBytes: maxAudioBytes.value(),
  };
}

export const lineWebhook = onRequest(
  {
    region: "asia-east1",
    memory: "512MiB",
    timeoutSeconds: 60,
    maxInstances: 5,
    serviceAccount:
      runtimeServiceAccount,
    secrets: [lineChannelSecret, lineChannelAccessToken, lineOwnerUserId, openaiApiKey],
  },
  async (request, response) => {
    const receivedAtMs = Date.now();
    observeWebhookLifecycle(request, response, logger, receivedAtMs);
    const signatureHeader = request.header("x-line-signature");
    const input = {method: request.method, rawBody: request.rawBody, signature: signatureHeader};
    const result = asyncTranslationEnabled.value() ?
      databaseWritesPaused.value() ? {status: 503, body: {ok: false, error: "Async translation requires database writes"}} :
        await enqueueTranslation(input, getFirestore(firebaseApp), lineChannelSecret.value(), receivedAtMs, logger) :
      await processLineWebhook(input, webhookDependencies(receivedAtMs));

    if (result.status === 405) {
      response.set("Allow", "POST");
    }

    response.status(result.status).json(result.body);
  },
);

export const conversationArchiveWorker = onDocumentCreated({document: `${ARCHIVE_JOBS}/{jobId}`, region: "asia-east1",
  retry: true, timeoutSeconds: 540, memory: "512MiB", maxInstances: 2, concurrency: 4, serviceAccount: runtimeServiceAccount,
  secrets: [lineChannelAccessToken]}, async event => {
  if (!conversationArchiveEnabled.value()) return;
  if (databaseWritesPaused.value()) throw new Error("database_writes_paused_archive_job_deferred_for_retry");
  await processArchiveJob(event.params.jobId, new FirestoreConversationArchiveStore(getFirestore(firebaseApp), projectID.value()),
    new LineArchiveContentSource(lineChannelAccessToken.value()), new GoogleArchiveObjectStore(projectID.value()));
});


export const translationWorker = onDocumentCreated({document: `${TRANSLATION_JOBS}/{jobId}`, region: "asia-east1",
  retry: true, timeoutSeconds: 60, memory: "512MiB", minInstances: 0, maxInstances: 5, concurrency: 1,
  serviceAccount: runtimeServiceAccount, secrets: [lineChannelSecret, lineChannelAccessToken, lineOwnerUserId, openaiApiKey]}, async event => {
  if (databaseWritesPaused.value()) throw new Error("database_writes_paused_translation_deferred_for_retry");
  await processTranslationJob(event.params.jobId, getFirestore(firebaseApp), webhookDependencies, logger);
});
