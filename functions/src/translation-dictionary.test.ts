import {expect, it, vi} from "vitest";
import {createDictionaryTransport} from "./translation-dictionary.js";
import {NmtDirectTranslator} from "./nmt-direct-translator.js";
import {NMT_TEST_PROJECT} from "./nmt-isolation.js";
import {SolReviewedTranslator} from "./sol-reviewed-translator.js";
import {SolResponsesClient, SOL_MODEL} from "./sol-responses-client.js";
import type {ControlledNmtRequest} from "./nmt-isolation.js";
import type {NmtResponse} from "./nmt-controlled-client.js";
import type {TranslationContext} from "./services.js";
const makeWire = (text: string, source = "en", target = "zh-TW", context?: TranslationContext) => createDictionaryTransport(text, source, target, [], context).wire;
const usage = {inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, reasoningTokens: 0};

it.each([["Fuconn", "en", "zh-TW", "阜康"], ["FUCONN!", "en", "zh-TW", "阜康!"], ["阜康", "zh-TW", "en", "Fuconn"]])(
  "translates dictionary-only %s locally without model calls", async (text, source, target, expected) => {
    const send = vi.fn(), review = vi.fn(), rewrite = vi.fn();
    const translator = new SolReviewedTranslator(new NmtDirectTranslator({projectId: NMT_TEST_PROJECT, profile: "nmt-direct-v1", protectedNames: []}, {translateText: send}),
      {review, rewrite}, {begin: async () => {}, finish: async () => {}}, []);
    expect(await translator.translate(text!, source!, target!)).toBe(expected);
    expect(send).not.toHaveBeenCalled(); expect(review).not.toHaveBeenCalled(); expect(rewrite).not.toHaveBeenCalled();
  });

it.each([["Fuconn will confirm.", "en", "zh-TW", " will confirm.", "將確認。", "阜康將確認。"],
  ["阜康會確認。", "zh-TW", "en", "會確認。", " will confirm.", "Fuconn will confirm."]])(
  "uses original protected spelling on the wire and maps only validated %s", async (text, source, target, before, after, expected) => {
    const send = vi.fn(async (request: ControlledNmtRequest) => [{translations: [{translatedText: request.contents[0]!.replace(before!, after!)}]}] as [NmtResponse]);
    const translator = new NmtDirectTranslator({projectId: NMT_TEST_PROJECT, profile: "nmt-direct-v1", protectedNames: []}, {translateText: send});
    expect(await translator.translate(text!, source!, target!)).toBe(expected);
    expect(send).toHaveBeenCalledOnce(); expect(send.mock.calls[0]![0]).toMatchObject({mimeType: "text/html"});
    expect(send.mock.calls[0]![0].contents[0]).toContain(source === "en" ? ">Fuconn</span>" : ">阜康</span>");
  });

it("preserves repetitions, paragraph layout and native mention offsets after length changes", () => {
  const text = "😀 Fuconn @Alex\r\n\r\nFuconn and Fuconn @Mira";
  const natives = [text.indexOf("@Alex"), text.indexOf("@Mira")].map(start => ({start, length: 5}));
  const wire = makeWire(text, "en", "zh-TW", {protectedRanges: natives});
  const result = wire.decode(wire.contents[0]!);
  expect(result.text).toBe("😀 阜康 @Alex\r\n\r\n阜康 and 阜康 @Mira");
  expect(result.ranges).toEqual(natives.map(range => ({sourceStart: range.start, start: result.text.indexOf(text.slice(range.start, range.start + range.length)), length: 5})));
});

it.each(["Fuconn2", "xFuconn", "Fuconn_name", "Fuconn-BK", "https://Fuconn.com", "Fuconn@example.com", "<Fuconn>"])(
  "does not replace substrings, codes, contacts or source markup: %s", text => {
    const wire = makeWire(text);
    expect(wire.decode(wire.contents[0]!).text).toBe(text);
  });
it.each(["@Fuconn", "Copy exactly「Fuconn」", "Fuconn"])("honors native and explicit preservation for %s", text => {
  const context = text === "@Fuconn" ? {protectedRanges: [{start: 0, length: text.length}]} : text === "Fuconn" ? {copyExactRanges: [{start: 0, length: text.length}]} : undefined;
  const wire = makeWire(text, "en", "zh-TW", context);
  expect(wire.decode(wire.contents[0]!).text).toBe(text);
});
it("maps an ordinary occurrence beside a native occurrence of the same name", () => {
  const wire = makeWire("Fuconn @Fuconn", "en", "zh-TW", {protectedRanges: [{start: 7, length: 7}]});
  expect(wire.decode(wire.contents[0]!)).toEqual({text: "阜康 @Fuconn", ranges: [{sourceStart: 7, start: 3, length: 7}]});
});
it("maps Chinese substrings in company names and keeps ordinary target-language names", () => {
  const wire = makeWire("阜康公司與阜康", "zh-TW", "en");
  expect(wire.decode(wire.contents[0]!).text).toBe("Fuconn公司與Fuconn");
  for (const [text, source, target] of [["Fuconn", "zh-TW", "en"], ["阜康", "en", "zh-TW"], ["阜康", "zh-TW", "vi"], ["Fuconn", "vi", "zh-TW"]]) {
    const other = makeWire(text!, source!, target!); expect(other.decode(other.contents[0]!).text).toBe(text);
  }
});
it.each(["changed", "missing", "duplicate", "paragraph"])("rejects %s dictionary literals before replacement", mutation => {
  const wire = makeWire("Fuconn will confirm.\nFuconn will reply.");
  let output = wire.contents[0]!;
  if (mutation === "changed") output = output.replace(">Fuconn</span>", ">Other</span>");
  if (mutation === "missing") output = output.replace(/<span[^>]*>Fuconn<\/span>/u, "");
  if (mutation === "duplicate") output = output.replace(" will confirm.", " Fuconn will confirm.");
  if (mutation === "paragraph") output = output.replace('id="l0"', 'id="l1"');
  expect(() => wire.decode(output)).toThrow();
});
it("enforces the output limit after expanding Chinese dictionary entries", () => {
  const wire = makeWire("阜康阜康" + "。".repeat(4489), "zh-TW", "en");
  expect(() => wire.decode(wire.contents[0]!)).toThrow();
});
it("handles a long dictionary-only body locally without HTML decoding", async () => {
  const send = vi.fn();
  const translator = new NmtDirectTranslator({projectId: NMT_TEST_PROJECT, profile: "nmt-direct-v1", protectedNames: []}, {translateText: send});
  expect(await translator.translate("阜康".repeat(600), "zh-TW", "en")).toBe(Array(600).fill("Fuconn").join(" "));
  await expect(translator.translate("阜康".repeat(751), "zh-TW", "en")).rejects.toMatchObject({reason: "output_too_long"});
  expect(send).not.toHaveBeenCalled();
});
it.each(["xFuconn", "Fuconn2", "Fuconn_name"])("does not count an ordinary substring in %s as a dictionary occurrence", other => {
  const wire = makeWire("Fuconn and " + other + " will confirm.");
  const translated = wire.contents[0]!.replace(" and " + other + " will confirm.", "和其他名稱將確認。");
  expect(wire.decode(translated).text).toBe("阜康和其他名稱將確認。");
});
it.each([["will confirm", "Fuconn will confirm"], [" confirms", "Fuconn confirms"], ["'s order", "Fuconn's order"], ["-related", "Fuconn-related"], [".", "Fuconn."]])(
  "renders English word boundaries before %s", (suffix, expected) => {
    const wire = makeWire("阜康會確認。", "zh-TW", "en");
    expect(wire.decode(wire.contents[0]!.replace("會確認。", suffix!)).text).toBe(expected);
  });
it("renders a left English boundary and adjusts following native offsets", () => {
  const source = "請阜康向@Alex確認。", wire = makeWire(source, "zh-TW", "en", {protectedRanges: [{start: 4, length: 5}]});
  const response = wire.contents[0]!.replace("請", "Ask").replace("向", "to tell ").replace("確認。", " to confirm.");
  expect(wire.decode(response)).toEqual({text: "Ask Fuconn to tell @Alex to confirm.", ranges: [{sourceStart: 4, start: 19, length: 5}]});
});
it.each(["OK", "NOT_GOOD"] as const)("applies dictionary on Sol %s path", async verdict => {
  const source = "阜康會確認。", wire = makeWire(source, "zh-TW", "en"), carrier = wire.contents[0]!.replace("會確認。", " will confirm.");
  const send = vi.fn(async () => [{translations: [{translatedText: carrier}]}] as [NmtResponse]);
  const review = vi.fn(async () => ({verdict, reason: "名稱對應正確", usage}));
  const rewrite = vi.fn(async () => ({translation: carrier, usage}));
  const translator = new SolReviewedTranslator(new NmtDirectTranslator({projectId: NMT_TEST_PROJECT, profile: "nmt-direct-v1", protectedNames: []}, {translateText: send}),
    {review, rewrite}, {begin: async () => {}, finish: async () => {}}, []);
  expect(await translator.translate(source, "zh-TW", "en")).toBe("Fuconn will confirm.");
  expect(review).toHaveBeenCalledWith(source, "Fuconn will confirm.", "zh-TW", "en", {status: "not_quoted"}, expect.any(Number));
  if (verdict === "NOT_GOOD") {expect(rewrite).toHaveBeenCalledOnce(); expect(rewrite.mock.calls[0]).toBeDefined();}
  else expect(rewrite).not.toHaveBeenCalled();
});
it("informs only the English Sol reviewer of the trusted dictionary", async () => {
  const send = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({model: SOL_MODEL, status: "completed",
    output: [{type: "message", role: "assistant", status: "completed", content: [{type: "output_text", text: JSON.stringify({verdict: "OK", reason: "正確"})}]}],
    usage: {input_tokens: 1, output_tokens: 1}}));
  const client = new SolResponsesClient("synthetic", send);
  for (const language of ["en", "vi"]) await client.review("Fuconn", "阜康", language, "zh-TW", {status: "not_quoted"}, 1000);
  expect(JSON.parse(send.mock.calls[0]![1]!.body as string).instructions).toContain('"en":"Fuconn","zh":"阜康"');
  expect(JSON.parse(send.mock.calls[1]![1]!.body as string).instructions).not.toContain("Fuconn");
});
