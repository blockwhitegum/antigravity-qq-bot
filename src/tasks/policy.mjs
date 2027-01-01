import { isChatAllowed, isUserDenied, parseChatKey } from '../qq/onebot-http.mjs';
import { auditOutboundText } from '../qq/text-utils.mjs';

export function taskAccess(config) {
  const scope = config?.runtime?.tasks?.access ?? 'owner';
  return ['owner', 'allowlist'].includes(scope) ? scope : 'off';
}

// Never inherit allowAllWhenEmpty. A group grant belongs to each real
// member addressing the bot, not to the last person who mentioned it.
export function canRequestTask(config, chatKey, userId) {
  const chat = parseChatKey(chatKey);
  const user = String(userId || '');
  if (!chat || chat.key !== chatKey || !/^[1-9]\d{0,19}$/.test(user) ||
      !isChatAllowed(config, chatKey) || isUserDenied(config, user) ||
      config.runtime?.mode !== 'antigravity') return false;
  const scope = taskAccess(config);
  const owner = Boolean(config.ownerQQ) && String(config.ownerQQ) === user;
  if (scope === 'off' || (scope === 'owner' && !owner)) return false;
  if (chat.kind === 'private') {
    return user === chat.id && (owner || config.allow?.private?.includes(user) === true);
  }
  return config.allow?.groups?.includes(chat.id) === true;
}

export function stillAuthorized(config, plan) {
  return canRequestTask(config, plan.chatKey, plan.userId) &&
    (!plan.web || config.runtime.allowWebSearch === true) &&
    (!plan.app || (config.runtime.allowComputerUse === true && (!plan.web || config.runtime.allowBrowser !== false)));
}

export function isPublicQuery(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 &&
    auditOutboundText(value).ok &&
    !/(?:@u\d+|(?:group|private):\d+|@ME\b|QQ_TASK|(?:^|\D)\d{7,}(?:\D|$)|我(?:上次|之前|刚才).{0,8}(?:说|聊|发)|谁(?:发过|说过|提过)|\[PROTOCOL\]|https?:\/\/\S+[@?]|(?:聊天记录|私聊内容|验证码|个人资料|账号密码))/i.test(value);
}
