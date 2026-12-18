import { describe, it, expect } from "vitest";
import { stripUnsupportedModalities, capImageCount } from "../../open-sse/translator/concerns/modality.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const claudeImage = (id) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: id } });
const openaiImage = (id) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${id}` } });
const NOTE = "[Earlier image omitted: this model accepts at most 2 images per conversation.]";

describe("capImageCount", () => {
  it("claude: keeps the newest images, counting those inside tool results", () => {
    const body = { messages: [
      { role: "user", content: [{ type: "text", text: "look" }, claudeImage("a")] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [claudeImage("b")] }] },
      { role: "user", content: [claudeImage("c"), { type: "text", text: "and this" }] },
    ] };

    expect(capImageCount(body, FORMATS.CLAUDE, 2)).toBe(1);

    expect(body.messages[0].content).toEqual([{ type: "text", text: "look" }, { type: "text", text: NOTE }]);
    expect(body.messages[2].content[0].content).toEqual([claudeImage("b")]);
    expect(body.messages[3].content[0]).toEqual(claudeImage("c"));
  });

  it("openai: replaces the oldest image_url parts", () => {
    const body = { messages: [
      { role: "user", content: [openaiImage("a"), openaiImage("b")] },
      { role: "user", content: [openaiImage("c")] },
    ] };

    expect(capImageCount(body, FORMATS.OPENAI, 2)).toBe(1);
    expect(body.messages[0].content).toEqual([{ type: "text", text: NOTE }, openaiImage("b")]);
    expect(body.messages[1].content).toEqual([openaiImage("c")]);
  });

  it("leaves the body alone under the limit or without a limit", () => {
    const body = { messages: [{ role: "user", content: [openaiImage("a"), openaiImage("b")] }] };
    expect(capImageCount(body, FORMATS.OPENAI, 2)).toBe(0);
    expect(capImageCount(body, FORMATS.OPENAI, null)).toBe(0);
    expect(body.messages[0].content).toEqual([openaiImage("a"), openaiImage("b")]);
  });
});

describe("stripUnsupportedModalities on Claude tool results", () => {
  it("removes images a tool returned when the model has no vision", () => {
    const body = { messages: [
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "ok" }, claudeImage("a")] }] },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ] };

    stripUnsupportedModalities(body, FORMATS.CLAUDE, { vision: false, audioInput: true, pdf: true });

    expect(body.messages[0].content[0].content).toEqual([
      { type: "text", text: "ok" },
      { type: "text", text: "[Previous image omitted from context.]" },
    ]);
  });
});

describe("Abliteration capabilities", () => {
  const provider = "openai-compatible-chat-567c2a82";
  it("accepts 4 images on the two vision models and none on the large text models", () => {
    expect(getCapabilitiesForModel(provider, "abliterated-model-large-flash")).toMatchObject({ vision: true, maxImages: 4 });
    expect(getCapabilitiesForModel(provider, "abliterated-model")).toMatchObject({ vision: true, maxImages: 4 });
    expect(getCapabilitiesForModel(provider, "abliterated-model-large")).toMatchObject({ vision: false, maxImages: null });
    expect(getCapabilitiesForModel(provider, "abliterated-model-large-v2")).toMatchObject({ vision: false, maxImages: null });
  });
});
