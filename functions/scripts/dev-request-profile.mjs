export function devRuntimeConfiguration(env) {
  const selected = {};
  for (const line of env.split(/\r\n|\r|\n/)) {
    const match = /^(TRANSLATION_ENGINE|NMT_REQUEST_PROFILE|TEST_RUNTIME_SERVICE_ACCOUNT|SOL_REVIEW_ENABLED|CONVERSATION_ARCHIVE_ENABLED|ASYNC_TRANSLATION_ENABLED|DB_WRITES_PAUSED)=(.*)$/.exec(line);
    if (!match) continue;
    if (Object.hasOwn(selected, match[1])) throw Error('Test runtime configuration mismatch: duplicate controlled parameter');
    selected[match[1]] = match[2];
  }
  const engine = selected.TRANSLATION_ENGINE, profile = selected.NMT_REQUEST_PROFILE ?? 'legacy-glossary';
  const legacy = engine === 'nmt-glossary' && profile === 'legacy-glossary';
  const direct = engine === 'nmt-direct' && ['nmt-direct-v1', 'nmt-direct-glossary-v1'].includes(profile);
  if ((!legacy && !direct) || selected.TEST_RUNTIME_SERVICE_ACCOUNT !== 'nmt-test-runtime@line-auto-translate-bot-dev.iam.gserviceaccount.com') throw Error('Test runtime configuration mismatch');
  if (selected.SOL_REVIEW_ENABLED !== undefined && !['true', 'false'].includes(selected.SOL_REVIEW_ENABLED)) throw Error('Invalid Sol review switch');
  if (selected.SOL_REVIEW_ENABLED === 'true' && !direct) throw Error('Sol review requires NMT direct');
  if (selected.CONVERSATION_ARCHIVE_ENABLED !== undefined && !['true', 'false'].includes(selected.CONVERSATION_ARCHIVE_ENABLED)) throw Error('Invalid conversation archive switch');
  if (selected.ASYNC_TRANSLATION_ENABLED !== undefined && !['true', 'false'].includes(selected.ASYNC_TRANSLATION_ENABLED)) throw Error('Invalid async translation switch');
  if (selected.ASYNC_TRANSLATION_ENABLED === 'true' && selected.DB_WRITES_PAUSED === 'true') throw Error('Async translation requires database writes');
  return {engine, profile, ...(selected.ASYNC_TRANSLATION_ENABLED === 'true' ? {asyncTranslationEnabled: true} : {}), ...(selected.CONVERSATION_ARCHIVE_ENABLED === 'true' ? {archiveEnabled: true} : {}), ...(selected.SOL_REVIEW_ENABLED === 'true' ? {solReviewEnabled: true} : {}), glossaryRequired: profile !== 'nmt-direct-v1'};
}
export function devDeployTargets(configuration) {return ['functions:lineWebhook', ...(configuration.archiveEnabled ? ['functions:conversationArchiveWorker'] : []), ...(configuration.asyncTranslationEnabled ? ['functions:translationWorker'] : [])].join(',');}
// The archive worker's planned retry policy requires explicit non-interactive Firebase acceptance.
export function devDeployOptions(configuration, target) {
  if (target && !devDeployTargets(configuration).split(',').includes('functions:' + target)) throw Error('Deployment target not enabled');
  return ['--only',target ? 'functions:' + target : devDeployTargets(configuration),...(configuration.archiveEnabled || configuration.asyncTranslationEnabled ? ['--force'] : [])];
}
