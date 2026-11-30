import fs from 'node:fs';
import path from 'node:path';
import {Firestore, FieldValue} from 'firebase-admin/firestore';
import {compileDictionary, DICTIONARY_COLLECTION, DICTIONARY_META_ID, DICTIONARY_MAX_ENTRIES} from '../lib/dictionary-schema.js';
import {planDictionaryChange} from '../lib/dictionary-admin.js';

// Every mutation defaults to a checked dry-run and requires the current revision.
const args = {};
for (const argument of process.argv.slice(2)) {
  const match = /^--([a-z-]+)(?:=(.*))?$/u.exec(argument);
  if (!match || Object.hasOwn(args, match[1]) || !['mode', 'project', 'credentials', 'file', 'id', 'expected-revision', 'execute', 'allow-production'].includes(match[1])) throw Error('Unknown or duplicated dictionary argument');
  args[match[1]] = match[2] ?? true;
}
const mode = args.mode ?? 'list';
if (!['validate', 'list', 'init', 'put', 'disable'].includes(mode)) throw Error('Unknown dictionary mode');
const readJson = file => JSON.parse(fs.readFileSync(path.resolve(file), 'utf8').replace(/^\uFEFF/u, ''));
if (mode === 'validate') {
  if (!args.file || args.execute || args.project || args.credentials) throw Error('Offline validate requires only --file');
  const snapshot = compileDictionary(readJson(args.file));
  console.log(JSON.stringify({valid: true, revision: snapshot.revision, entries: snapshot.entries.length}));
} else {
  const project = args.project, credentials = args.credentials;
  if (!['line-auto-translate-bot', 'line-auto-translate-bot-dev'].includes(project) || typeof credentials !== 'string') throw Error('Explicit supported project and isolated credentials required');
  if (process.env.FIRESTORE_EMULATOR_HOST) throw Error('Cloud dictionary tool refuses emulator redirects');
  let adc;
  try {adc = readJson(credentials);} catch {throw Error('Credential file unavailable or invalid');}
  if (adc.type !== 'authorized_user' || adc.quota_project_id !== project) throw Error('Credential project mismatch');
  const execute = args.execute === true;
  if (args.execute !== undefined && !execute) throw Error('--execute must be a standalone flag');
  if (execute && mode === 'list') throw Error('List never writes');
  if (execute && project === 'line-auto-translate-bot' && args['allow-production'] !== true) throw Error('PRD mutation requires explicit --allow-production');
  const revision = args['expected-revision'] === undefined ? undefined : Number(args['expected-revision']);
  if (['put', 'disable'].includes(mode) && (!Number.isSafeInteger(revision) || revision < 1)) throw Error('Current --expected-revision required');
  let change;
  if (mode === 'init') change = {kind: 'init'};
  if (mode === 'put') {
    if (typeof args.file !== 'string' || typeof args.id !== 'string') throw Error('Put requires --id and --file containing one entry');
    change = {kind: 'put', id: args.id, data: readJson(args.file)};
  }
  if (mode === 'disable') {if (typeof args.id !== 'string') throw Error('Disable requires --id'); change = {kind: 'disable', id: args.id};}
  const db = new Firestore({projectId: project, keyFilename: path.resolve(credentials)});
  const collection = db.collection(DICTIONARY_COLLECTION), query = collection.limit(DICTIONARY_MAX_ENTRIES + 2);
  const documents = snapshot => snapshot.docs.map(doc => ({id: doc.id, data: doc.data()}));
  try {
    if (mode === 'list') {
      const snapshot = compileDictionary(documents(await query.get()));
      console.log(JSON.stringify({project, collection: DICTIONARY_COLLECTION, revision: snapshot.revision, entries: snapshot.entries}, null, 2));
    } else {
      const preview = planDictionaryChange(documents(await query.get()), change, revision);
      const snapshot = compileDictionary(preview);
      if (execute) await db.runTransaction(async transaction => {
        const current = documents(await transaction.get(query));
        const plan = planDictionaryChange(current, change, revision);
        const writes = change.kind === 'init' ? plan : plan.filter(doc => doc.id === DICTIONARY_META_ID || doc.id === change.id);
        for (const doc of writes) {
          const data = {...doc.data, updatedAt: FieldValue.serverTimestamp()};
          if (change.kind === 'init') transaction.create(collection.doc(doc.id), data);
          else transaction.set(collection.doc(doc.id), data);
        }
      }, {maxAttempts: 1});
      console.log(JSON.stringify({project, collection: DICTIONARY_COLLECTION, mode, executed: execute, revision: snapshot.revision, entries: snapshot.entries.length}));
    }
  } catch {console.error('Dictionary operation failed; existing data is unchanged unless the transaction committed. Inspect current revision before retrying.'); process.exitCode = 1;}
  finally {await db.terminate();}
}
