import { isPublicQuery, stillAuthorized } from './policy.mjs';

const deny = { decision: 'deny', reason: 'This task has no current grant for that action.' };
const allow = { decision: 'allow' };

// The conversation id is supplied by Antigravity itself. Neither a prompt
// marker nor another chat's tool arguments can mint an authorization.
export function bindTask(memory, plan, conversationId, expiresAtMs, ticket = '') {
  const episode = memory.createEpisode({ chatKey: 'task:' + plan.chatKey, conversationId });
  const key = 'task:' + conversationId;
  const { chatKey, userId, kind, web, app } = plan;
  const revoke = () => {
    try {
      memory.db.prepare('DELETE FROM meta WHERE key=?').run(key);
    } finally {
      memory.retireEpisode(episode.id, { status: 'archived' });
    }
  };
  try {
    memory.db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(key,
      JSON.stringify({ chatKey, userId, kind, web, app, expiresAtMs, ticket, conversationId }));
  } catch (e) {
    revoke();
    throw e;
  }
  revoke.episodeId = episode.id;
  return revoke;
}

export function taskToolDecision({ config, conversationId, managedInfo, grant, nowMs,
  rawName, tool, isHub, args, nested }) {
  if (!grant || !conversationId || grant.conversationId !== conversationId ||
      managedInfo.status !== 'active' || managedInfo.chatKey !== 'task:' + grant.chatKey ||
      !Number.isFinite(grant.expiresAtMs) || grant.expiresAtMs <= nowMs ||
      !config || !stillAuthorized(config, grant)) return deny;
  if (rawName === 'search_web' && grant.kind === 'search' && grant.web === true &&
      isPublicQuery(args?.query ?? args?.Query)) return allow;
  if (grant.kind !== 'desktop' || !grant.app || !grant.ticket || !isHub || tool !== 'qq_context' ||
      !nested || nested.action !== 'app' || nested.msg_id !== grant.ticket ||
      nested.chat_key !== grant.chatKey) return deny;
  return allow;
}
