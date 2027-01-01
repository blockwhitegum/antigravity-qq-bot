import { isChatAllowed, parseChatKey } from './onebot-http.mjs';
import { containsSticker } from './sticker-command.mjs';

const reads = new Set(['memory_recall', 'qq_context']);
const sameChatTools = new Set([...reads, 'memory_mutate', 'qq_sleep_hint', 'qq_send']);

// Outbound DM permission does not grant the right to read that DM.
// Both runtime paths share this policy. Each transport still enforces its
// own whitelist and message/attachment checks.
export function allowsChatTool({
  source, target, tool, config, sharedGroups, consolidating = false, args = {},
}) {
  if (!sameChatTools.has(tool) || !parseChatKey(source) || !parseChatKey(target)) return false;
  if (config && (!isChatAllowed(config, source) || !isChatAllowed(config, target))) return false;
  if ((tool === 'qq_send' && containsSticker(args?.messages)) ||
      (tool === 'qq_context' && String(args?.action) === 'book') ||
      (tool === 'memory_mutate' && String(args?.action) === 'tag_sticker')) {
    return !consolidating && source === target;
  }
  if (consolidating) return source === target && (reads.has(tool) || tool === 'memory_mutate');
  if (source === target) return true;
  // Only the local confirmation handler can forward to a different QQ
  // chat in the Antigravity runtime. Its recipient and text are immutable.
  if (tool === 'qq_send' && config?.runtime?.mode === 'antigravity') return false;

  const toDm = target.startsWith('private:');
  const ownerDm = Boolean(config?.ownerQQ) && source === 'private:' + config.ownerQQ;
  if (tool === 'qq_send' && toDm) {
    return Boolean(config && (target === 'private:' + config.ownerQQ || config.allow?.private?.includes(target.slice(8))));
  }
  if (!source.startsWith('private:')) return false;
  if (toDm) {
    return ownerDm && config.runtime?.ownerReadOtherDms === true &&
      config.allow?.private?.includes(target.slice(8)) === true && reads.has(tool);
  }
  if (!Array.isArray(sharedGroups) || !sharedGroups.includes(target)) return false;
  // Owner-initiated group actions retain the existing whitelist boundary.
  return reads.has(tool) || ownerDm;
}
