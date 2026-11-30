export const DICTIONARY_COLLECTION = "translationDictionary";
export const DICTIONARY_META_ID = "_meta";
export const DICTIONARY_MAX_ENTRIES = 500;
export type DictionaryMode = "zh-en" | "zh-vi";
interface EntryBase {id: string; enabled: boolean; modes: readonly DictionaryMode[]}
export type DictionaryEntry = EntryBase & (
  {kind: "mapping"; en: string; zh: string} |
  {kind: "name"; text: string} | {kind: "trade"; text: string} | {kind: "phrase"; text: string} |
  {kind: "local"; source: string; target: string; sourceLanguage: "en" | "zh-TW"; targetLanguage: "en" | "zh-TW"}
);
export interface DictionaryDocument {id: string; data: unknown}
export interface DictionarySnapshot {readonly revision: number; readonly entries: readonly DictionaryEntry[]; readonly fingerprint: string}
export class DictionaryConfigurationError extends Error {
  constructor() {super("Dictionary configuration is invalid."); this.name = "DictionaryConfigurationError";}
}
function invalid(): never {throw new DictionaryConfigurationError();}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}
function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value !== value.trim() || value.length > 160 || /[\p{Cc}\p{Cs}\u2028\u2029<>]/u.test(value)) return invalid();
  return value;
}
const key = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[\t\p{Zs}]+/gu, " ");
export function dictionaryEntry(id: string, value: unknown): DictionaryEntry {
  if (!/^[a-z0-9][a-z0-9_-]{0,79}$/u.test(id)) return invalid();
  const data = record(value), modes = data.modes;
  if (typeof data.enabled !== "boolean" || !Array.isArray(modes) || !modes.length || modes.length > 2 ||
      modes.some(mode => !["zh-en", "zh-vi"].includes(mode)) || new Set(modes).size !== modes.length) return invalid();
  if (data.kind !== "phrase" && (modes.length !== 1 || modes[0] !== "zh-en")) return invalid();
  const base = {id, enabled: data.enabled, modes: Object.freeze([...modes].sort()) as readonly DictionaryMode[]};
  let result: DictionaryEntry, fields: string[];
  if (data.kind === "mapping") {result = {...base, kind: "mapping", en: text(data.en), zh: text(data.zh)}; fields = ["en", "zh"];}
  else if (data.kind === "name" || data.kind === "trade" || data.kind === "phrase") {
    result = {...base, kind: data.kind, text: text(data.text)}; fields = ["text"];
  } else if (data.kind === "local") {
    if (!(data.sourceLanguage === "en" && data.targetLanguage === "zh-TW" || data.sourceLanguage === "zh-TW" && data.targetLanguage === "en")) return invalid();
    result = {...base, kind: "local", source: text(data.source), target: text(data.target), sourceLanguage: data.sourceLanguage, targetLanguage: data.targetLanguage};
    fields = ["source", "target", "sourceLanguage", "targetLanguage"];
  } else return invalid();
  if (Object.keys(data).some(field => !["kind", "enabled", "modes", "updatedAt", "note", ...fields].includes(field)) ||
      data.note !== undefined && (typeof data.note !== "string" || data.note.length > 500)) return invalid();
  return Object.freeze(result);
}
export function compileDictionary(documents: readonly DictionaryDocument[]): DictionarySnapshot {
  if (documents.length > DICTIONARY_MAX_ENTRIES + 1 || new Set(documents.map(doc => doc.id)).size !== documents.length) return invalid();
  const meta = record(documents.find(doc => doc.id === DICTIONARY_META_ID)?.data);
  if (meta.schemaVersion !== 1 || meta.state !== "ready" || !Number.isSafeInteger(meta.revision) || (meta.revision as number) < 1 ||
      !Number.isSafeInteger(meta.entryCount) || meta.entryCount !== documents.length - 1) return invalid();
  const entries = documents.filter(doc => doc.id !== DICTIONARY_META_ID).map(doc => dictionaryEntry(doc.id, doc.data)).sort((a, b) => a.id.localeCompare(b.id));
  const seen = new Set<string>(); let characters = 0;
  for (const entry of entries) {
    const values = entry.kind === "mapping" ? [entry.en, entry.zh] : entry.kind === "local" ? [entry.source, entry.target] : [entry.text];
    characters += values.reduce((sum, value) => sum + value.length, 0);
    if (!entry.enabled) continue;
    const sources = entry.kind === "mapping" ? [entry.en, entry.zh] : entry.kind === "local" ? [entry.source, ...[".", "!", "。", "！"].map(end => entry.source + end)] : [entry.text];
    const identities = new Set(entry.modes.flatMap(mode => sources.map(source => mode + ":" + key(source))));
    for (const identity of identities) {
      if (seen.has(identity)) return invalid();
      seen.add(identity);
    }
  }
  if (characters > 32000) return invalid();
  return Object.freeze({revision: meta.revision as number, entries: Object.freeze(entries), fingerprint: JSON.stringify(entries)});
}
export function dictionaryEntries<K extends DictionaryEntry["kind"]>(snapshot: DictionarySnapshot, kind: K, mode: DictionaryMode = "zh-en") {
  return snapshot.entries.filter((entry): entry is Extract<DictionaryEntry, {kind: K}> => entry.enabled && entry.kind === kind && entry.modes.includes(mode));
}
export function dictionaryPhrases(snapshot: DictionarySnapshot, mode: DictionaryMode = "zh-en"): readonly string[] {
  return dictionaryEntries(snapshot, "phrase", mode).map(entry => entry.text);
}
