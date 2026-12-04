// Strip multimodal content blocks a model cannot read, BEFORE translation.
// Driven by getCapabilitiesForModel: vision/audioInput/pdf. Replaces removed
// media with a short text placeholder so messages never become empty.
import { FORMATS } from "../formats.js";

// Placeholder text inserted where a media block was removed.
// Current turn: explain the active model can't read what the user just sent.
const PLACEHOLDER_CURRENT = {
  vision: "[image omitted: model has no vision support]",
  audioInput: "[audio omitted: model has no audio support]",
  pdf: "[file omitted: model has no document support]",
};
// Earlier turns: neutral (a combo may route to a different model each turn).
const PLACEHOLDER_PREV = {
  vision: "[Previous image omitted from context.]",
  audioInput: "[Previous audio omitted from context.]",
  pdf: "[Previous file omitted from context.]",
};
const ph = (cap, isLast) => (isLast ? PLACEHOLDER_CURRENT : PLACEHOLDER_PREV)[cap];

// Map gemini inlineData/fileData mime prefix -> capability it requires.
function capForMime(mime) {
  if (typeof mime !== "string") return null;
  if (mime.startsWith("image/")) return "vision";
  if (mime.startsWith("audio/")) return "audioInput";
  if (mime === "application/pdf") return "pdf";
  return null;
}

// OpenAI chat content block -> required capability (null = plain text/other, keep).
function capForOpenAIBlock(block) {
  const t = block?.type;
  if (t === "image_url" || t === "image") return "vision";
  if (t === "input_audio" || t === "audio_url") return "audioInput";
  if (t === "file") return "pdf";
  return null;
}

// Claude content block -> required capability.
function capForClaudeBlock(block) {
  const t = block?.type;
  if (t === "image") return "vision";
  if (t === "document") return "pdf";
  return null;
}

// Filter an array of content blocks; drop unsupported, inject one placeholder per kind.
// isLast = block belongs to the current user turn (picks the explanatory placeholder).
function filterBlocks(blocks, capOf, caps, removed, isLast) {
  const out = [];
  for (const block of blocks) {
    const cap = capOf(block);
    if (cap && caps[cap] === false) { removed.add(cap); continue; }
    out.push(block);
  }
  for (const cap of removed) out.push({ type: "text", text: ph(cap, isLast) });
  return out;
}

// OpenAI / OpenAI-compatible chat messages[].content[].
function stripOpenAI(body, caps) {
  if (!Array.isArray(body.messages)) return;
  const last = body.messages.length - 1;
  body.messages.forEach((msg, i) => {
    if (caps.vision === false) {
      if (Array.isArray(msg.images)) delete msg.images;
      if (Array.isArray(msg.experimental_attachments)) {
        msg.experimental_attachments = msg.experimental_attachments.filter(
          (a) => !(a?.contentType?.startsWith("image/") || (typeof a?.url === "string" && a.url.startsWith("data:image/")))
        );
      }
      if (Array.isArray(msg.attachments)) {
        msg.attachments = msg.attachments.filter(
          (a) => !(a?.contentType?.startsWith("image/") || (typeof a?.url === "string" && a.url.startsWith("data:image/")))
        );
      }
    }
    if (!Array.isArray(msg.content)) return;
    const removed = new Set();
    msg.content = filterBlocks(msg.content, capForOpenAIBlock, caps, removed, i === last);
  });
}

// Claude messages[].content[], including the media a tool returned inside a
// tool_result (Claude Code screenshots, Read on an image file). The Claude→OpenAI
// translator lifts those into the following user turn, so they count as input too.
function stripClaude(body, caps) {
  if (!Array.isArray(body.messages)) return;
  const last = body.messages.length - 1;
  body.messages.forEach((msg, i) => {
    if (!Array.isArray(msg.content)) return;
    const removed = new Set();
    msg.content = filterBlocks(msg.content, capForClaudeBlock, caps, removed, i === last);
    for (const block of msg.content) {
      if (block?.type !== "tool_result" || !Array.isArray(block.content)) continue;
      block.content = filterBlocks(block.content, capForClaudeBlock, caps, new Set(), i === last);
    }
  });
}

// OpenAI Responses input[].content[] (input_image / input_file).
function stripResponses(body, caps) {
  if (!Array.isArray(body.input)) return;
  const last = body.input.length - 1;
  body.input.forEach((item, i) => {
    if (!Array.isArray(item.content)) return;
    const removed = new Set();
    item.content = item.content.filter((b) => {
      const cap = b?.type === "input_image" ? "vision" : b?.type === "input_file" ? "pdf" : null;
      if (cap && caps[cap] === false) { removed.add(cap); return false; }
      return true;
    });
    for (const cap of removed) item.content.push({ type: "input_text", text: ph(cap, i === last) });
  });
}

// Gemini / gemini-cli contents[].parts[] (inlineData / fileData by mime).
function stripGeminiParts(contents, caps) {
  if (!Array.isArray(contents)) return;
  const last = contents.length - 1;
  contents.forEach((c, i) => {
    if (!Array.isArray(c.parts)) return;
    const removed = new Set();
    c.parts = c.parts.filter((p) => {
      const mime = p?.inlineData?.mimeType || p?.fileData?.mimeType;
      const cap = capForMime(mime);
      if (cap && caps[cap] === false) { removed.add(cap); return false; }
      return true;
    });
    for (const cap of removed) c.parts.push({ text: ph(cap, i === last) });
  });
}

/**
 * Remove media blocks the model can't read, in-place on the source-format body.
 * @param {object} body - request body (source format)
 * @param {string} sourceFormat - one of FORMATS
 * @param {object} caps - capabilities from getCapabilitiesForModel
 * @returns {boolean} true if anything was stripped-eligible (cap false for some modality)
 */
export function stripUnsupportedModalities(body, sourceFormat, caps) {
  if (!body || !caps) return false;
  // Fast exit: model supports everything we'd strip.
  if (caps.vision !== false && caps.audioInput !== false && caps.pdf !== false) return false;

  switch (sourceFormat) {
    case FORMATS.OPENAI:
    case FORMATS.OLLAMA:
    case FORMATS.KIRO:
    case FORMATS.CURSOR:
    case FORMATS.COMMANDCODE:
      stripOpenAI(body, caps);
      break;
    case FORMATS.CLAUDE:
      stripClaude(body, caps);
      break;
    case FORMATS.OPENAI_RESPONSES:
    case FORMATS.OPENAI_RESPONSE:
    case FORMATS.CODEX:
      stripResponses(body, caps);
      break;
    case FORMATS.GEMINI:
    case FORMATS.GEMINI_CLI:
    case FORMATS.VERTEX:
      stripGeminiParts(body.contents, caps);
      break;
    case FORMATS.ANTIGRAVITY:
      stripGeminiParts(body?.request?.contents, caps);
      break;
    default:
      stripOpenAI(body, caps);
  }
  return true;
}

// ── Image count cap ──────────────────────────────────────────────────────
// Some upstreams reject a request whose history holds more than N images
// (Abliteration: 4, "media_count_exceeded"). Clients resend the whole history
// every turn, so once a session crosses N every later turn fails. Keep the N
// newest images and swap the older ones for a text placeholder in place.

const isImageMime = (mime) => typeof mime === "string" && mime.startsWith("image/");

// Every image slot in the body, oldest first: { list, index, placeholder }.
function imageSlots(body, sourceFormat) {
  const slots = [];
  const scan = (list, isImage, placeholder) => {
    if (!Array.isArray(list)) return;
    list.forEach((item, index) => { if (isImage(item)) slots.push({ list, index, placeholder }); });
  };
  const text = (t) => ({ type: "text", text: t });
  const inputText = (t) => ({ type: "input_text", text: t });
  const geminiText = (t) => ({ text: t });
  const geminiImage = (p) => isImageMime(p?.inlineData?.mimeType) || isImageMime(p?.fileData?.mimeType);

  switch (sourceFormat) {
    case FORMATS.CLAUDE:
      for (const msg of body.messages || []) {
        if (!Array.isArray(msg?.content)) continue;
        for (const block of msg.content) {
          // A tool result sits before the blocks that follow it in the same turn.
          if (block?.type === "tool_result") scan(block.content, (b) => b?.type === "image", text);
        }
        scan(msg.content, (b) => b?.type === "image", text);
      }
      break;
    case FORMATS.OPENAI_RESPONSES:
    case FORMATS.OPENAI_RESPONSE:
    case FORMATS.CODEX:
      for (const item of body.input || []) {
        scan(item?.content, (b) => b?.type === "input_image", inputText);
        scan(item?.output, (b) => b?.type === "input_image", inputText);
      }
      break;
    case FORMATS.GEMINI:
    case FORMATS.GEMINI_CLI:
    case FORMATS.VERTEX:
      for (const c of body.contents || []) scan(c?.parts, geminiImage, geminiText);
      break;
    case FORMATS.ANTIGRAVITY:
      for (const c of body?.request?.contents || []) scan(c?.parts, geminiImage, geminiText);
      break;
    default:
      for (const msg of body.messages || []) {
        scan(msg?.content, (b) => b?.type === "image_url" || b?.type === "image", text);
      }
  }
  return slots;
}

/**
 * Keep at most `maxImages` images (the newest) in the source-format body, in place.
 * @param {object} body - request body (source format)
 * @param {string} sourceFormat - one of FORMATS
 * @param {number|null|undefined} maxImages - capability limit; null/undefined = unlimited
 * @returns {number} how many images were replaced by a placeholder
 */
export function capImageCount(body, sourceFormat, maxImages) {
  if (!body || !Number.isInteger(maxImages) || maxImages < 0) return 0;
  const slots = imageSlots(body, sourceFormat);
  const excess = slots.length - maxImages;
  if (excess <= 0) return 0;
  const note = `[Earlier image omitted: this model accepts at most ${maxImages} images per conversation.]`;
  for (const { list, index, placeholder } of slots.slice(0, excess)) list[index] = placeholder(note);
  return excess;
}
