// A reserved final bubble keeps the five-tool schema and the existing
// screenshot permission boundary intact. Never interpret a file path.
export function containsSticker(messages) {
  return /\[\s*\[?\s*sticker\s*[:：]|\bs_[\da-f]{12}\b/i.test(String(messages ?? ''));
}

export function parseStickerSend(args) {
  if (!containsSticker(args.messages)) return null;
  const bubbles = Array.isArray(args.messages) ? [...args.messages] : [args.messages];
  const last = String(bubbles.pop()).trim();
  const id = /^\[\[sticker:(s_[0-9a-f]{12})\]\]$/.exec(last)?.[1];
  if (!id || args.image_shot || args.poke_user_id || bubbles.some((b) => typeof b !== 'string' || containsSticker(b))) {
    return { error: 'Use one offered sticker as the last bubble, without a shot or poke.' };
  }
  return { id, bubbles };
}
