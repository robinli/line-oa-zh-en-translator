import {compileDictionary, DICTIONARY_META_ID, dictionaryEntry, type DictionaryDocument} from "./dictionary-schema.js";
import {DEFAULT_DICTIONARY_DOCUMENTS} from "./dictionary-defaults.js";
export type DictionaryChange = {kind: "init"} | {kind: "put"; id: string; data: unknown} | {kind: "disable"; id: string};
export function planDictionaryChange(documents: readonly DictionaryDocument[], change: DictionaryChange, expectedRevision?: number): readonly DictionaryDocument[] {
  if (change.kind === "init") {
    if (documents.length) throw new Error("Dictionary already has data; initialization refuses to overwrite it.");
    return structuredClone(DEFAULT_DICTIONARY_DOCUMENTS);
  }
  const current = compileDictionary(documents);
  if (current.revision !== expectedRevision) throw new Error("Dictionary revision changed; inspect current data before retrying.");
  const previous = documents.find(doc => doc.id === change.id);
  if (change.kind === "disable" && !previous) throw new Error("Dictionary entry not found.");
  const data = change.kind === "put" ? change.data : {...previous!.data as object, enabled: false};
  dictionaryEntry(change.id, data);
  const next = documents.filter(doc => doc.id !== change.id && doc.id !== DICTIONARY_META_ID);
  next.push({id: change.id, data});
  next.push({id: DICTIONARY_META_ID, data: {schemaVersion: 1, state: "ready", revision: current.revision + 1, entryCount: next.length}});
  compileDictionary(next);
  return next;
}
