import {createRequire} from "node:module";
import {compileDictionary, DICTIONARY_META_ID, type DictionaryDocument} from "./dictionary-schema.js";
// Bootstrap/offline compatibility only. Production always requires a Firestore snapshot.
const seed = createRequire(__filename)("../config/translation-dictionary.seed.json") as {entries: Array<{id: string} & Record<string, unknown>>};
export const DEFAULT_DICTIONARY_DOCUMENTS: readonly DictionaryDocument[] = [
  {id: DICTIONARY_META_ID, data: {schemaVersion: 1, state: "ready", revision: 1, entryCount: seed.entries.length}},
  ...seed.entries.map(({id, ...data}) => ({id, data})),
];
export const DEFAULT_DICTIONARY = compileDictionary(DEFAULT_DICTIONARY_DOCUMENTS);
