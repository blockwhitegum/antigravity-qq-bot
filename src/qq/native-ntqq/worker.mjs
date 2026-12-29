// Native macOS headless NTQQ worker process.
// Runs directly under /opt/homebrew/bin/node with DYLD_INSERT_LIBRARIES pointing
// to libqq_magic.dylib so /Applications/QQ.app/Contents/Resources/app/wrapper.node
// loads and runs all protocol + signing services natively without Docker or QQ GUI.

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MsgCache,
  UinUidMap,
  ntRecordToOneBotEvent,
  oneBotSegmentsToNtElements,
  readImageInfo,
} from './onebot-converter.mjs';
import { buildCleanSubprocessEnv, extractFileContent } from '../file-parser.mjs';
import { parseOneBotMessage } from '../text-utils.mjs';

const config = JSON.parse(process.env.NATIVE_NTQQ_CONFIG || '{}');
const qqInfo = config.qqInfo || {};
const dataDir = path.resolve(config.dataDir || path.join(process.cwd(), 'data', 'ntqq'));
const globalDir = path.join(dataDir, 'Global');
const accountsRootDir = path.join(dataDir, 'Accounts');
const mediaCacheDir = path.join(path.dirname(dataDir), 'media');
const machineIdPath = path.join(dataDir, 'machine-id.txt');
const lastLoginPath = path.join(dataDir, 'last-login.json');
const uinUidCachePath = path.join(dataDir, 'uin-uid-cache.json');
const msgIdCounterPath = path.join(dataDir, 'msg-id-counter.txt');
let reverseWsUrl = String(config.reverseWsUrl || 'ws://127.0.0.1:3021/onebot/v11/ws');
let reverseWsToken = String(config.reverseWsToken || '');

fs.mkdirSync(globalDir, { recursive: true });
fs.mkdirSync(accountsRootDir, { recursive: true });
fs.mkdirSync(mediaCacheDir, { recursive: true });

function loadOrCreateMachineId() {
  try {
    const existing = fs.readFileSync(machineIdPath, 'utf8').trim();
    if (existing.length >= 16) return existing;
  } catch {}
  const id = crypto.randomUUID();
  fs.writeFileSync(machineIdPath, `${id}\n`, 'utf8');
  return id;
}

const machineId = loadOrCreateMachineId();

// Pin every N-API handle and callback object so V8 GC never collects napi_wrap refs.
const pinned = [];
function pin(obj) {
  pinned.push(obj);
  return obj;
}

function ipcSend(msg) {
  if (typeof process.send === 'function' && process.connected) {
    try { process.send(msg, () => {}); } catch {}
  }
}

function emitLog(level, message) {
  const line = String(message ?? '');
  ipcSend({ type: 'log', level, message: line, tsMs: Date.now() });
}

function safeStr(v) {
  return v == null ? '' : String(v);
}

function loadInitialShortId() {
  let saved = 0;
  try {
    const n = Number(fs.readFileSync(msgIdCounterPath, 'utf8').trim());
    if (Number.isFinite(n) && n > 0 && n < 2_100_000_000) saved = Math.floor(n);
  } catch {}
  const epochFloor = Math.max(200_000, Math.floor((Date.now() - 1_750_000_000_000) / 1000) * 10);
  const next = Math.max(saved + 500, epochFloor);
  return Math.min(next, 2_100_000_000);
}

const uinUidMap = new UinUidMap();
const msgCache = new MsgCache({ capacity: 2000, startId: loadInitialShortId() });
const memberNameMap = new Map();
const pendingSends = new Set();
const pendingMediaDownloads = new Map();
const pendingPttTranslations = new Map();
let uinUidSaveTimer = null;
let msgIdSaveTimer = null;

function persistMsgIdCounter(immediate = false) {
  const writeNow = () => {
    msgIdSaveTimer = null;
    try {
      fs.writeFileSync(msgIdCounterPath, `${msgCache.nextShortId}\n`, 'utf8');
    } catch {}
  };
  if (immediate) {
    if (msgIdSaveTimer) {
      clearTimeout(msgIdSaveTimer);
      msgIdSaveTimer = null;
    }
    writeNow();
    return;
  }
  if (msgIdSaveTimer) return;
  msgIdSaveTimer = setTimeout(writeNow, 1500);
  msgIdSaveTimer.unref?.();
}

persistMsgIdCounter(true);

function loadUinUidCache() {
  try {
    const raw = fs.readFileSync(uinUidCachePath, 'utf8');
    const obj = JSON.parse(raw);
    if (obj && typeof obj === 'object') {
      for (const [uin, uid] of Object.entries(obj)) {
        uinUidMap.remember(uin, uid);
      }
    }
  } catch {}
}

function scheduleSaveUinUidCache() {
  if (uinUidSaveTimer) return;
  uinUidSaveTimer = setTimeout(() => {
    uinUidSaveTimer = null;
    try {
      const out = {};
      for (const [uin, uid] of uinUidMap.uinToUid.entries()) {
        out[uin] = uid;
      }
      fs.writeFileSync(uinUidCachePath, JSON.stringify(out, null, 2) + '\n', 'utf8');
    } catch {}
  }, 1000);
  uinUidSaveTimer.unref?.();
}

function rememberUinUid(uin, uid, nick = '') {
  const prev = uinUidMap.getUid(uin);
  uinUidMap.remember(uin, uid);
  const now = uinUidMap.getUid(uin);
  if (now && now !== prev) scheduleSaveUinUidCache();
  if (uin && nick) memberNameMap.set(String(uin), String(nick));
}

loadUinUidCache();

let wrapper = null;
let engine = null;
let netSvc = null;
let loginSvc = null;
let startupSession = null;
let session = null;
let msgSvc = null;
let groupSvc = null;
let uixSvc = null;
let buddySvc = null;
let profileSvc = null;

let state = 'starting';
let stateText = '正在初始化原生 NTQQ 内核...';
let selfUin = '';
let selfUid = '';
let selfNick = '';
let avatarUrl = '';
let quickLoginAccounts = [];
let groups = [];
let lastQr = null;
let ws = null;
let wsConnected = false;
let wsReconnectTimer = null;
let wsHeartbeatTimer = null;
let sessionActivated = false;
let activatingSession = false;
let shuttingDown = false;
let loginConnected = false;
let msfOnline = false;
let msfRecoveryTimer = null;
let kickedOffline = false;
let pendingQrRequest = false;
let forceQrRequest = false;
let autoQuickLoginAttempted = false;
let quickLoginFallbackTimer = null;
let lastQuickLoginAttemptUin = '';
let loginListPoll = null;
let activeProbeTimer = null;
let lastSelfCheckAtMs = 0;
let lastSelfCheckOk = true;
let lastError = '';

function clearMsfRecoveryTimer() {
  if (msfRecoveryTimer) {
    clearTimeout(msfRecoveryTimer);
    msfRecoveryTimer = null;
  }
}

function disconnectReverseWs() {
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  if (wsHeartbeatTimer) {
    clearInterval(wsHeartbeatTimer);
    wsHeartbeatTimer = null;
  }
  wsConnected = false;
  if (ws) {
    const sock = ws;
    ws = null;
    try { sock.close(); } catch {}
  }
}

function handleKickedOffline(rawInfo, source = 'kernel') {
  const info = (rawInfo && typeof rawInfo === 'object') ? rawInfo : {};
  const title = safeStr(info.tipsTitle || '').trim();
  const desc = safeStr(info.tipsDesc || info.errMsg || info.msg || '').trim();
  const reason = [title, desc].filter(Boolean).join('：') || 'QQ 登录态已失效或已在其他设备登录，请重新扫码登录';
  emitLog('warn', `Account kicked/invalidated (${source}): ${reason}`);
  clearMsfRecoveryTimer();
  clearQuickLoginTimer();
  kickedOffline = true;
  msfOnline = false;
  sessionActivated = false;
  lastQr = null;
  lastError = reason;
  disconnectReverseWs();
  setState('kicked', reason);
}

function loadSavedLogin() {
  try {
    const raw = fs.readFileSync(lastLoginPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && /^\d{5,}$/.test(String(parsed.uin || ''))) {
      return parsed;
    }
  } catch {}
  return null;
}

function saveLastLogin({ uin, uid, nickName }) {
  try {
    fs.writeFileSync(
      lastLoginPath,
      JSON.stringify({ uin: safeStr(uin), uid: safeStr(uid), nickName: safeStr(nickName), updatedAtMs: Date.now() }, null, 2) + '\n',
      'utf8'
    );
  } catch {}
}

function discoverSavedUin() {
  const fromQuickList = quickLoginAccounts.find((a) => a.isQuickLogin && /^\d{5,}$/.test(a.uin));
  if (fromQuickList) return fromQuickList.uin;
  const saved = loadSavedLogin();
  if (saved?.uin) return String(saved.uin);
  try {
    const dirs = fs.readdirSync(accountsRootDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d{5,}$/.test(d.name))
      .map((d) => {
        try {
          return { name: d.name, mtimeMs: fs.statSync(path.join(accountsRootDir, d.name)).mtimeMs };
        } catch {
          return { name: d.name, mtimeMs: 0 };
        }
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (dirs[0]?.name) return dirs[0].name;
  } catch {}
  return '';
}

function clearQuickLoginTimer() {
  if (quickLoginFallbackTimer) {
    clearTimeout(quickLoginFallbackTimer);
    quickLoginFallbackTimer = null;
  }
}

function triggerQuickLogin(uin, { fallbackToQrMs = 6500 } = {}) {
  const cleanUin = safeStr(uin).trim();
  if (!/^\d+$/.test(cleanUin)) {
    emitLog('warn', `Invalid quick_login uin: ${cleanUin}`);
    return;
  }
  clearQuickLoginTimer();
  lastQuickLoginAttemptUin = cleanUin;
  lastError = '';
  setState('logging_in', `正在快速登录 QQ ${cleanUin}...`);

  if (fallbackToQrMs > 0) {
    quickLoginFallbackTimer = setTimeout(() => {
      quickLoginFallbackTimer = null;
      if (!sessionActivated && !activatingSession && !lastQr) {
        emitLog('warn', `Quick login for QQ ${cleanUin} timed out; switching to QR code.`);
        requestQrCodeNow();
      }
    }, fallbackToQrMs);
    quickLoginFallbackTimer.unref?.();
  }

  try {
    const r = loginSvc.quickLoginWithUin(cleanUin);
    if (r && typeof r.then === 'function') {
      r.then((res) => {
        emitLog('info', `quickLoginWithUin result: ${Number(res?.result)}`);
        if (res && res.result !== undefined && Number(res.result) !== 0) {
          clearQuickLoginTimer();
          lastError = safeStr(res.loginErrorInfo?.errMsg || `快速登录失败(${res.result})，正在切换为扫码登录`);
          emitLog('warn', lastError);
          requestQrCodeNow();
        }
      }).catch((err) => {
        clearQuickLoginTimer();
        lastError = safeStr(err?.message || err);
        emitLog('warn', `quickLoginWithUin error: ${lastError}`);
        requestQrCodeNow();
      });
    }
  } catch (err) {
    clearQuickLoginTimer();
    lastError = safeStr(err?.message || err);
    emitLog('warn', `quickLoginWithUin threw: ${lastError}`);
    requestQrCodeNow();
  }
}

function generateUniqueMsgId(chatType) {
  if (!msgSvc || typeof msgSvc.generateMsgUniqueId !== 'function') return '0';
  const nowStr = String(Date.now());
  for (const args of [[chatType, nowStr], [chatType]]) {
    try {
      const id = safeStr(msgSvc.generateMsgUniqueId(...args)).trim();
      if (id && /^\d+$/.test(id) && id !== '0') return id;
    } catch {}
  }
  return '0';
}

function settlePendingSend(entry, outcome) {
  if (!entry || entry.settled) return;
  entry.settled = true;
  pendingSends.delete(entry);
  if (entry.postQueueTimer) clearTimeout(entry.postQueueTimer);
  if (entry.hardTimer) clearTimeout(entry.hardTimer);
  entry.resolve(outcome);
}

function findMatchingPendingSend(rec, { allowPeerFallback = false } = {}) {
  const recMsgId = safeStr(rec?.msgId).trim();
  if (recMsgId && recMsgId !== '0') {
    for (const entry of pendingSends) {
      if (entry.msgId === recMsgId || entry.assignedMsgId === recMsgId) {
        return entry;
      }
    }
  }
  if (allowPeerFallback) {
    const recPeerUid = safeStr(rec?.peerUid).trim();
    const recChatType = Number(rec?.chatType) || 0;
    for (const entry of pendingSends) {
      if ((!recChatType || entry.peer.chatType === recChatType) && (!recPeerUid || safeStr(entry.peer.peerUid) === recPeerUid)) {
        return entry;
      }
    }
  }
  return null;
}

async function sendMsgWithAck(peer, elements) {
  const uniqueMsgId = generateUniqueMsgId(peer.chatType);
  const hasRichMedia = Array.isArray(elements) && elements.some((e) => Number(e?.elementType) === 2 || Number(e?.elementType) === 3);
  return new Promise((resolve, reject) => {
    const entry = {
      msgId: uniqueMsgId,
      assignedMsgId: uniqueMsgId !== '0' ? uniqueMsgId : '',
      assignedSeq: '0',
      peer,
      hasRichMedia,
      uploadCompleted: false,
      settled: false,
      postQueueTimer: null,
      hardTimer: null,
      resolve,
    };
    pendingSends.add(entry);

    entry.hardTimer = setTimeout(() => {
      if (entry.hasRichMedia && !entry.uploadCompleted && (!entry.assignedSeq || entry.assignedSeq === '0')) {
        settlePendingSend(entry, {
          result: -2,
          errMsg: 'NTQQ rich media upload timed out after 25s',
        });
        return;
      }
      settlePendingSend(entry, {
        result: 0,
        msgId: entry.assignedMsgId || (uniqueMsgId !== '0' ? uniqueMsgId : ''),
        msgSeq: entry.assignedSeq || '0',
      });
    }, hasRichMedia ? 25_000 : 4_000);
    entry.hardTimer.unref?.();

    let ret;
    try {
      ret = msgSvc.sendMsg(uniqueMsgId, peer, elements, new Map());
    } catch (err) {
      if (!entry.settled) {
        entry.settled = true;
        pendingSends.delete(entry);
        if (entry.postQueueTimer) clearTimeout(entry.postQueueTimer);
        if (entry.hardTimer) clearTimeout(entry.hardTimer);
        reject(err);
      }
      return;
    }

    if (ret && typeof ret.then === 'function') {
      ret.then((res) => {
        if (res && res.result !== undefined && Number(res.result) !== 0) {
          settlePendingSend(entry, {
            result: Number(res.result),
            errMsg: safeStr(res.errMsg || 'sendMsg failed'),
          });
        } else if (res) {
          settlePendingSend(entry, {
            result: 0,
            msgId: safeStr(res.msgId || entry.assignedMsgId || (uniqueMsgId !== '0' ? uniqueMsgId : '')),
            msgSeq: safeStr(res.msgSeq || entry.assignedSeq || '0'),
          });
        }
      }).catch((err) => {
        if (!entry.settled) {
          entry.settled = true;
          pendingSends.delete(entry);
          if (entry.postQueueTimer) clearTimeout(entry.postQueueTimer);
          if (entry.hardTimer) clearTimeout(entry.hardTimer);
          reject(err);
        }
      });
    }
  });
}

function reportStatus(extra = {}) {
  const mem = process.memoryUsage();
  ipcSend({
    type: 'status',
    state,
    stateText,
    selfUin,
    selfUid,
    selfNick,
    avatarUrl,
    msfOnline,
    kickedOffline,
    lastSelfCheckAtMs,
    lastSelfCheckOk,
    reverseWsUrl,
    reverseWsConnected: wsConnected,
    rssMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
    qr: lastQr,
    quickLoginAccounts,
    groups,
    lastError,
    ...extra,
  });
}

function setState(nextState, nextText, extra = {}) {
  state = nextState;
  stateText = nextText;
  reportStatus(extra);
}

function extractLoginAccounts(res) {
  const rawList = Array.isArray(res)
    ? res
    : (Array.isArray(res?.LocalLoginInfoList)
      ? res.LocalLoginInfoList
      : (Array.isArray(res?.localLoginInfoList)
        ? res.localLoginInfoList
        : (Array.isArray(res?.loginInfoList) ? res.loginInfoList : [])));
  return rawList.map((item) => {
    const uin = safeStr(item.uin || item.account);
    const uid = safeStr(item.uid);
    if (uin && uid) uinUidMap.remember(uin, uid);
    return {
      uin,
      uid,
      nickName: safeStr(item.nickName || item.nickname || uin),
      faceUrl: safeStr(item.faceUrl || item.facePath || (uin ? `https://q1.qlogo.cn/g?b=qq&nk=${uin}&s=100` : '')),
      isQuickLogin: Boolean(item.isQuickLogin ?? true),
      isAutoLogin: Boolean(item.isAutoLogin ?? false),
    };
  }).filter((a) => /^\d+$/.test(a.uin));
}

async function refreshLoginList() {
  if (!loginSvc) return [];
  try {
    const res = await loginSvc.getLoginList();
    quickLoginAccounts = extractLoginAccounts(res);
    reportStatus();
    return quickLoginAccounts;
  } catch (err) {
    emitLog('warn', `getLoginList failed: ${err?.message || err}`);
    return quickLoginAccounts;
  }
}

function requestQrCodeNow() {
  if (!loginSvc) {
    pendingQrRequest = true;
    return;
  }
  if (!loginConnected) {
    pendingQrRequest = true;
    setState('connecting', '正在连接腾讯 MSF 登录服务器...');
    try { loginSvc.connect(); } catch {}
    return;
  }
  pendingQrRequest = false;
  lastError = '';
  setState('qr_loading', '正在向 QQ 服务器请求登录二维码...');
  try {
    loginSvc.getQRCodePicture();
  } catch (err) {
    lastError = String(err?.message || err);
    emitLog('error', `getQRCodePicture failed: ${lastError}`);
    setState('error', `获取二维码失败: ${lastError}`);
  }
}

function normalizeGroups(list) {
  const arr = Array.isArray(list) ? list : [];
  return arr.map((g) => ({
    groupId: safeStr(g.groupCode || g.groupId || g.peerUid),
    groupName: safeStr(g.groupName || g.remarkName || g.groupCode || ''),
    memberCount: Number(g.memberCount || 0),
    maxMember: Number(g.maxMember || 0),
  })).filter((g) => /^\d+$/.test(g.groupId));
}

async function refreshGroupList(force = false) {
  if (!groupSvc) return [];
  if (groups.length > 0 && !force) return groups;
  const attempts = [
    () => groupSvc.getGroupList(Boolean(force)),
    () => groupSvc.getGroupList(),
  ];
  let lastErr = null;
  for (const fn of attempts) {
    try {
      const res = await fn();
      const list = Array.isArray(res) ? res : (res?.groupList || res?.result?.groupList || []);
      if (Array.isArray(list) && list.length > 0) {
        groups = normalizeGroups(list);
        reportStatus();
      }
      return groups;
    } catch (err) {
      lastErr = err;
      if (!/Invalid argument/i.test(safeStr(err?.message || err))) break;
    }
  }
  if (lastErr && groups.length === 0) {
    emitLog('warn', `getGroupList failed: ${lastErr?.message || lastErr}`);
  }
  return groups;
}

async function fetchGroupMembersForOneBot(groupIdStr) {
  if (!groupSvc) return [];
  let sceneId = null;
  try {
    sceneId = groupSvc.createMemberListScene(groupIdStr, 'groupMemberList_MainWindow');
    const res = await groupSvc.getNextMemberList(sceneId, undefined, 200);
    const infos = res?.result?.infos;
    const members = [];
    const entries = infos instanceof Map
      ? [...infos.values()]
      : (infos && typeof infos === 'object' ? Object.values(infos) : (Array.isArray(res?.infos) ? res.infos : []));

    for (const m of entries) {
      const uin = safeStr(m.uin);
      const uid = safeStr(m.uid);
      if (uin && uid) uinUidMap.remember(uin, uid);
      const displayName = safeStr(m.cardName || m.nick || uin);
      if (uin && displayName) memberNameMap.set(uin, displayName);
      const roleNum = Number(m.role || 2);
      const role = roleNum === 4 ? 'owner' : (roleNum === 3 ? 'admin' : 'member');
      if (/^\d+$/.test(uin)) {
        members.push({
          group_id: Number(groupIdStr) || 0,
          user_id: Number(uin) || 0,
          nickname: safeStr(m.nick || uin),
          card: safeStr(m.cardName || ''),
          role,
        });
      }
    }
    return members;
  } catch (err) {
    emitLog('warn', `get_group_member_list(${groupIdStr}) failed: ${err?.message || err}`);
    return [];
  } finally {
    if (sceneId != null && typeof groupSvc.destroyMemberListScene === 'function') {
      try { groupSvc.destroyMemberListScene(sceneId); } catch {}
    }
  }
}

function ingestBuddyCategories(raw) {
  const categories = Array.isArray(raw) ? raw : (Array.isArray(raw?.data) ? raw.data : (Array.isArray(raw?.buddyCategory) ? raw.buddyCategory : []));
  let count = 0;
  for (const cat of categories) {
    const list = Array.isArray(cat?.buddyList) ? cat.buddyList : (Array.isArray(cat?.buddyUids) ? [] : (cat?.uin && cat?.uid ? [cat] : []));
    for (const b of list) {
      const uin = safeStr(b?.uin).trim();
      const uid = safeStr(b?.uid).trim();
      const nick = safeStr(b?.remark || b?.nick || '');
      if (uin && uid) {
        rememberUinUid(uin, uid, nick);
        count += 1;
      }
    }
  }
  return count;
}

async function refreshBuddyList(force = false) {
  if (!buddySvc || typeof buddySvc.getBuddyList !== 'function') return 0;
  for (const args of [[Boolean(force)], []]) {
    try {
      const res = await buddySvc.getBuddyList(...args);
      const n = ingestBuddyCategories(res);
      if (n > 0) return n;
      return 0;
    } catch (err) {
      if (!/Invalid argument/i.test(safeStr(err?.message || err))) break;
    }
  }
  return 0;
}

async function ensureUidForUin(uinStr, { groupIdStr = '' } = {}) {
  const cleanUin = safeStr(uinStr).trim();
  const existing = uinUidMap.getUid(cleanUin);
  if (existing) return existing;
  if (uixSvc && typeof uixSvc.getUid === 'function') {
    try {
      const res = await uixSvc.getUid([cleanUin]);
      const uidInfo = res?.uidInfo;
      if (uidInfo instanceof Map) {
        const found = uidInfo.get(cleanUin);
        if (found) {
          rememberUinUid(cleanUin, found);
          return String(found);
        }
      } else if (uidInfo && typeof uidInfo === 'object' && uidInfo[cleanUin]) {
        rememberUinUid(cleanUin, uidInfo[cleanUin]);
        return String(uidInfo[cleanUin]);
      }
    } catch {}
  }
  await refreshBuddyList(true);
  const fromBuddy = uinUidMap.getUid(cleanUin);
  if (fromBuddy) return fromBuddy;

  if (groupIdStr) {
    await fetchGroupMembersForOneBot(groupIdStr);
    const found = uinUidMap.getUid(cleanUin);
    if (found) return found;
  }
  for (const g of groups.slice(0, 8)) {
    if (g.groupId === groupIdStr) continue;
    await fetchGroupMembersForOneBot(g.groupId);
    const found = uinUidMap.getUid(cleanUin);
    if (found) return found;
  }
  return '';
}

function detectImageMime(buf, filePath = '') {
  if (buf && buf.length >= 4) {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
    if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  }
  const low = String(filePath || '').toLowerCase();
  if (low.endsWith('.png')) return 'image/png';
  if (low.endsWith('.gif')) return 'image/gif';
  if (low.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

function extractThumbPaths(thumbPath) {
  const out = [];
  if (typeof thumbPath === 'string' && thumbPath.trim()) {
    out.push(thumbPath.trim());
  } else if (thumbPath instanceof Map) {
    for (const v of thumbPath.values()) {
      if (v && String(v).trim()) out.push(String(v).trim());
    }
  } else if (thumbPath && typeof thumbPath === 'object') {
    for (const v of Object.values(thumbPath)) {
      if (v && String(v).trim()) out.push(String(v).trim());
    }
  }
  return out;
}

function resizeAndReadImage(filePath, cacheKey) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size <= 0) return null;

  const safeKey = String(cacheKey || crypto.randomBytes(6).toString('hex')).replace(/[^A-Za-z0-9_.-]/g, '_');
  const resizedPath = path.join(mediaCacheDir, `${safeKey}.jpg`);
  let finalPath = filePath;

  const rawHead = Buffer.alloc(16);
  const fd = fs.openSync(filePath, 'r');
  try { fs.readSync(fd, rawHead, 0, 16, 0); } finally { fs.closeSync(fd); }
  const origMime = detectImageMime(rawHead, filePath);

  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sips') && (stat.size > 220 * 1024 || (origMime !== 'image/jpeg' && origMime !== 'image/png'))) {
    try {
      execFileSync('/usr/bin/sips', ['-Z', '1024', '-s', 'format', 'jpeg', '-s', 'formatOptions', '82', filePath, '--out', resizedPath], {
        timeout: 6000,
        stdio: 'ignore',
        env: buildCleanSubprocessEnv(),
      });
      if (fs.existsSync(resizedPath) && fs.statSync(resizedPath).size > 0) {
        finalPath = resizedPath;
      }
    } catch {}
  }

  const buf = fs.readFileSync(finalPath);
  if (buf.length === 0 || buf.length > 8 * 1024 * 1024) return null;
  const mimeType = detectImageMime(buf, finalPath);
  return {
    ok: true,
    mimeType,
    base64: buf.toString('base64'),
    localPath: finalPath,
    bytes: buf.length,
    fileName: path.basename(finalPath),
  };
}

function waitRichMediaDownload(ntMsgId, elementId, timeoutMs = 4500) {
  const key = `${safeStr(ntMsgId)}:${safeStr(elementId)}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const arr = pendingMediaDownloads.get(key) || [];
      pendingMediaDownloads.set(key, arr.filter((w) => w.resolve !== resolve));
      resolve('');
    }, timeoutMs);
    timer.unref?.();
    const list = pendingMediaDownloads.get(key) || [];
    list.push({ resolve, timer });
    pendingMediaDownloads.set(key, list);
  });
}

function findPicByMd5OnDisk(md5Hex) {
  const cleanMd5 = safeStr(md5Hex).trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(cleanMd5) || !selfUin) return '';
  try {
    const acctDir = path.join(accountsRootDir, selfUin);
    if (!fs.existsSync(acctDir)) return '';
    const stack = [acctDir];
    let visited = 0;
    while (stack.length > 0 && visited < 80) {
      const dir = stack.pop();
      visited += 1;
      for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, d.name);
        if (d.isDirectory()) {
          if (d.name !== 'logs' && d.name !== 'db' && d.name !== 'gpro') stack.push(full);
        } else if (d.isFile() && d.name.toLowerCase().startsWith(cleanMd5)) {
          try {
            if (fs.statSync(full).size > 64) return full;
          } catch {}
        }
      }
    }
  } catch {}
  return '';
}

async function resolveAndResizeImage({
  msg_id,
  msgId,
  index = 0,
  url = '',
  localPath = '',
  ntMsgId = '',
  elementId = '',
  md5 = '',
  chatType = 0,
  peerUid = '',
} = {}) {
  const lookupId = safeStr(msg_id || msgId).trim();
  const ntLookup = safeStr(ntMsgId).trim();
  const entry = (lookupId ? msgCache.resolve(lookupId) : null) || (ntLookup ? msgCache.resolve(ntLookup) : null);
  const rawEls = Array.isArray(entry?.raw?.elements) ? entry.raw.elements : [];
  const picEls = rawEls.filter((e) => Number(e?.elementType) === 2 && e.picElement);
  const el = picEls[index] || picEls[0] || null;
  const pe = el?.picElement || null;
  const targetNtMsgId = safeStr(entry?.ntMsgId || ntLookup).trim();
  const targetElementId = safeStr(el?.elementId || elementId).trim();
  const targetMd5 = safeStr(pe?.md5HexStr || md5).trim().toLowerCase();
  const cacheKey = `${safeStr(targetNtMsgId || targetMd5 || lookupId || Date.now())}_${index}`;

  const localCandidates = [
    path.join(mediaCacheDir, `${cacheKey}.jpg`),
    safeStr(localPath).trim(),
    safeStr(pe?.sourcePath).trim(),
    ...extractThumbPaths(pe?.thumbPath),
    targetMd5 ? findPicByMd5OnDisk(targetMd5) : '',
  ].filter(Boolean);

  for (const p of localCandidates) {
    const res = resizeAndReadImage(p, cacheKey);
    if (res) return res;
  }

  const targetChatType = Number(entry?.chatType || chatType) || 2;
  let targetPeerUid = safeStr(entry?.peerUid || peerUid).trim();
  if (targetChatType === 1 && /^\d+$/.test(targetPeerUid)) {
    targetPeerUid = (await ensureUidForUin(targetPeerUid)) || targetPeerUid;
  }

  if (targetNtMsgId && targetElementId && targetPeerUid && msgSvc && typeof msgSvc.getRichMediaElement === 'function') {
    for (const [downType, thumbSize] of [[1, 0], [2, 720]]) {
      const waiter = waitRichMediaDownload(targetNtMsgId, targetElementId, 4500);
      try {
        const ret = msgSvc.getRichMediaElement({
          fileModelId: '0',
          downSourceType: 0,
          downloadSourceType: 0,
          triggerType: 1,
          msgId: targetNtMsgId,
          chatType: targetChatType,
          peerUid: targetPeerUid,
          elementId: targetElementId,
          downloadType: downType,
          downType,
          thumbSize,
        });
        if (ret && typeof ret.catch === 'function') ret.catch(() => {});
      } catch (err) {
        emitLog('warn', `getRichMediaElement(${downType}) threw: ${err?.message || err}`);
      }
      const downloadedPath = await waiter;
      if (downloadedPath) {
        const res = resizeAndReadImage(downloadedPath, cacheKey);
        if (res) return res;
      }
      for (const p of [
        safeStr(localPath).trim(),
        safeStr(pe?.sourcePath).trim(),
        ...extractThumbPaths(pe?.thumbPath),
        targetMd5 ? findPicByMd5OnDisk(targetMd5) : '',
      ].filter(Boolean)) {
        const res = resizeAndReadImage(p, cacheKey);
        if (res) return res;
      }
    }
  }

  // 3. Fallback: direct HTTP download from originImageUrl / provided url
  const urls = [];
  const rawOrigin = safeStr(pe?.originImageUrl || pe?.url).trim();
  if (rawOrigin) {
    if (rawOrigin.startsWith('http://') || rawOrigin.startsWith('https://')) urls.push(rawOrigin);
    else if (rawOrigin.startsWith('/download')) urls.push(`https://multimedia.nt.qq.com.cn${rawOrigin}`);
    else if (rawOrigin.startsWith('/')) urls.push(`https://gchat.qpic.cn${rawOrigin}`);
  }
  const passedUrl = safeStr(url).trim();
  if (passedUrl && (passedUrl.startsWith('http://') || passedUrl.startsWith('https://')) && !urls.includes(passedUrl)) {
    urls.push(passedUrl);
  }

  for (const u of urls) {
    try {
      const resp = await fetch(u, {
        headers: { Referer: 'https://qzone.qq.com/', 'User-Agent': 'QQ/6.9.71' },
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) continue;
      const arrBuf = await resp.arrayBuffer();
      const buf = Buffer.from(arrBuf);
      if (buf.length < 64 || buf.length > 16 * 1024 * 1024) continue;
      const rawFile = path.join(mediaCacheDir, `${cacheKey}.raw`);
      fs.writeFileSync(rawFile, buf);
      const res = resizeAndReadImage(rawFile, cacheKey);
      if (res) return res;
    } catch {}
  }

  return { ok: false, error: `Could not fetch image for msg_id=${lookupId || 'unknown'}` };
}

async function resolveAndParseFile({
  msg_id,
  msgId,
  index = 0,
  localPath = '',
  fileName = '',
  ntMsgId = '',
  elementId = '',
  chatType = 0,
  peerUid = '',
  query = '',
  downloadOnly = false,
} = {}) {
  const lookupId = safeStr(msg_id || msgId).trim();
  const ntLookup = safeStr(ntMsgId).trim();
  const entry = (lookupId ? msgCache.resolve(lookupId) : null) || (ntLookup ? msgCache.resolve(ntLookup) : null);
  const rawEls = Array.isArray(entry?.raw?.elements) ? entry.raw.elements : [];
  const fileEls = rawEls.filter((e) => Number(e?.elementType) === 3 && e.fileElement);
  const el = fileEls[index] || fileEls[0] || null;
  const fe = el?.fileElement || null;
  const resolvedName = safeStr(fe?.fileName || fileName || '').trim();
  const baseName = resolvedName ? path.basename(resolvedName) : '';
  const cleanQuery = safeStr(query).trim();

  const finishFile = (foundPath) => {
    if (downloadOnly) {
      let sz = 0;
      try { sz = fs.statSync(foundPath).size; } catch {}
      return {
        ok: true,
        localPath: foundPath,
        fileName: resolvedName || path.basename(foundPath),
        sizeBytes: sz,
      };
    }
    return extractFileContent(foundPath, { fileName: resolvedName, query: cleanQuery });
  };

  const findExistingFilePath = () => {
    const candidates = [
      safeStr(localPath).trim(),
      safeStr(fe?.filePath).trim(),
      (selfUin && baseName) ? path.join(accountsRootDir, selfUin, baseName) : '',
    ].filter(Boolean);
    if (selfUin && baseName) {
      try {
        const acctDir = path.join(accountsRootDir, selfUin);
        for (const d of fs.readdirSync(acctDir, { withFileTypes: true })) {
          if (!d.isDirectory() || !d.name.startsWith('nt_qq_')) continue;
          const fileDir = path.join(acctDir, d.name, 'nt_data', 'File');
          if (!fs.existsSync(fileDir)) continue;
          candidates.push(path.join(fileDir, baseName));
          for (const sub of fs.readdirSync(fileDir, { withFileTypes: true })) {
            if (sub.isDirectory() && !sub.name.startsWith('Thumb')) {
              candidates.push(path.join(fileDir, sub.name, baseName));
            }
          }
        }
      } catch {}
    }
    for (const p of candidates) {
      try {
        if (fs.existsSync(p)) {
          const st = fs.statSync(p);
          if (st.isFile() && st.size > 0) return p;
        }
      } catch {}
    }
    return '';
  };

  const existingPath = findExistingFilePath();
  if (existingPath) {
    return finishFile(existingPath);
  }

  const targetNtMsgId = safeStr(entry?.ntMsgId || ntLookup).trim();
  const targetElementId = safeStr(el?.elementId || elementId).trim();
  const targetChatType = Number(entry?.chatType || chatType) || 2;
  let targetPeerUid = safeStr(entry?.peerUid || peerUid).trim();
  if (targetChatType === 1 && /^\d+$/.test(targetPeerUid)) {
    targetPeerUid = (await ensureUidForUin(targetPeerUid)) || targetPeerUid;
  }

  if (targetNtMsgId && targetElementId && targetPeerUid && msgSvc && typeof msgSvc.getRichMediaElement === 'function') {
    const waiter = waitRichMediaDownload(targetNtMsgId, targetElementId, 12_000);
    try {
      const ret = msgSvc.getRichMediaElement({
        fileModelId: '0',
        downSourceType: 0,
        downloadSourceType: 0,
        triggerType: 1,
        msgId: targetNtMsgId,
        chatType: targetChatType,
        peerUid: targetPeerUid,
        elementId: targetElementId,
        downloadType: 1,
        downType: 1,
        thumbSize: 0,
      });
      if (ret && typeof ret.catch === 'function') ret.catch(() => {});
    } catch (err) {
      emitLog('warn', `getRichMediaElement(file) threw: ${err?.message || err}`);
    }

    let pollTimer = null;
    const diskPoller = new Promise((resolve) => {
      const deadline = Date.now() + 12_000;
      let stablePath = '';
      let stableSize = -1;
      pollTimer = setInterval(() => {
        const found = findExistingFilePath();
        if (found) {
          try {
            const sz = fs.statSync(found).size;
            if (found === stablePath && sz > 0 && sz === stableSize) {
              clearInterval(pollTimer);
              pollTimer = null;
              resolve(found);
              return;
            }
            stablePath = found;
            stableSize = sz;
          } catch {}
        }
        if (Date.now() >= deadline) {
          clearInterval(pollTimer);
          pollTimer = null;
          resolve(findExistingFilePath() || '');
        }
      }, 250);
    });

    let downloadedPath = '';
    try {
      downloadedPath = await Promise.race([
        waiter.then((p) => p || ''),
        diskPoller,
      ]);
    } finally {
      if (pollTimer) clearInterval(pollTimer);
    }

    const finalPath = (downloadedPath && fs.existsSync(downloadedPath) && fs.statSync(downloadedPath).size > 0)
      ? downloadedPath
      : findExistingFilePath();
    if (finalPath) {
      return finishFile(finalPath);
    }
  }

  return { ok: false, error: `无法下载或读取文件 (msg_id=${lookupId || 'unknown'}, name=${resolvedName || 'unknown'})` };
}

function waitPttTranslation(ntMsgId, timeoutMs = 4500) {
  const key = safeStr(ntMsgId).trim();
  if (!key) return Promise.resolve('');
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const arr = pendingPttTranslations.get(key) || [];
      pendingPttTranslations.set(key, arr.filter((w) => w.resolve !== resolve));
      resolve('');
    }, timeoutMs);
    timer.unref?.();
    const list = pendingPttTranslations.get(key) || [];
    list.push({ resolve, timer });
    pendingPttTranslations.set(key, list);
  });
}

async function resolveAndDownloadAudio({
  msg_id,
  msgId,
  index = 0,
  localPath = '',
  url = '',
  fileName = '',
  md5 = '',
  ntMsgId = '',
  elementId = '',
  chatType = 0,
  peerUid = '',
  duration = 0,
  existingText = '',
  translateText = true,
} = {}) {
  const lookupId = safeStr(msg_id || msgId).trim();
  const ntLookup = safeStr(ntMsgId).trim();
  const entry = (lookupId ? msgCache.resolve(lookupId) : null) || (ntLookup ? msgCache.resolve(ntLookup) : null);
  const rawEls = Array.isArray(entry?.raw?.elements) ? entry.raw.elements : [];
  const pttEls = rawEls.filter((e) => Number(e?.elementType) === 4 && e.pttElement);
  const fileEls = rawEls.filter((e) => Number(e?.elementType) === 3 && e.fileElement);

  if (pttEls.length === 0 && (fileEls.length > 0 || (fileName && !/\.(amr|silk|slk|ptt)$/i.test(fileName) && !existingText && !duration))) {
    const dl = await resolveAndParseFile({
      msg_id: lookupId,
      index,
      localPath,
      fileName,
      ntMsgId: ntLookup,
      elementId,
      chatType,
      peerUid,
      downloadOnly: true,
    });
    if (dl.ok && dl.localPath) {
      return {
        ok: true,
        kind: 'audio_file',
        localPath: dl.localPath,
        fileName: dl.fileName || fileName,
        sizeBytes: dl.sizeBytes || 0,
        duration: Number(duration || 0) || 0,
        transcript: '',
      };
    }
  }

  const el = pttEls[index] || pttEls[0] || null;
  const ptt = el?.pttElement || null;
  const targetNtMsgId = safeStr(entry?.ntMsgId || ntLookup).trim();
  const targetElementId = safeStr(el?.elementId || elementId).trim();
  const targetMd5 = safeStr(ptt?.md5HexStr || md5).trim().toLowerCase();
  const resolvedName = safeStr(ptt?.fileName || fileName || (targetMd5 ? `${targetMd5}.amr` : 'voice.amr')).trim();
  const baseName = resolvedName ? path.basename(resolvedName) : 'voice.amr';
  const resolvedDuration = Number(ptt?.duration || duration || 0) || 0;
  let transcript = safeStr(ptt?.text || existingText).trim();

  const targetChatType = Number(entry?.chatType || chatType) || 2;
  let targetPeerUid = safeStr(entry?.peerUid || peerUid).trim();
  if (targetChatType === 1 && /^\d+$/.test(targetPeerUid)) {
    targetPeerUid = (await ensureUidForUin(targetPeerUid)) || targetPeerUid;
  }

  let asrPromise = Promise.resolve(transcript);
  if (!transcript && translateText && el && targetNtMsgId && targetPeerUid && msgSvc && typeof msgSvc.translatePtt2Text === 'function') {
    const waiter = waitPttTranslation(targetNtMsgId, 4500);
    try {
      const ret = msgSvc.translatePtt2Text(
        targetNtMsgId,
        { chatType: targetChatType, peerUid: targetPeerUid, guildId: '' },
        el
      );
      if (ret && typeof ret.catch === 'function') ret.catch(() => {});
    } catch (err) {
      emitLog('warn', `translatePtt2Text threw: ${err?.message || err}`);
    }
    asrPromise = waiter.then((t) => safeStr(t || ptt?.text || '').trim());
  }

  const findExistingAudioPath = () => {
    const candidates = [
      safeStr(localPath).trim(),
      safeStr(ptt?.filePath).trim(),
      (selfUin && baseName) ? path.join(accountsRootDir, selfUin, 'mobile_media', 'ptt', baseName) : '',
      targetMd5 ? findPicByMd5OnDisk(targetMd5) : '',
    ].filter(Boolean);
    if (selfUin && baseName) {
      try {
        const acctDir = path.join(accountsRootDir, selfUin);
        for (const d of fs.readdirSync(acctDir, { withFileTypes: true })) {
          if (!d.isDirectory() || !d.name.startsWith('nt_qq')) continue;
          for (const subKind of ['Ptt', 'File']) {
            const pttDir = path.join(acctDir, d.name, 'nt_data', subKind);
            if (!fs.existsSync(pttDir)) continue;
            candidates.push(path.join(pttDir, baseName));
            for (const sub of fs.readdirSync(pttDir, { withFileTypes: true })) {
              if (!sub.isDirectory()) continue;
              candidates.push(path.join(pttDir, sub.name, baseName));
              candidates.push(path.join(pttDir, sub.name, 'Ori', baseName));
            }
          }
        }
      } catch {}
    }
    for (const p of candidates) {
      try {
        if (fs.existsSync(p)) {
          const st = fs.statSync(p);
          if (st.isFile() && st.size > 16) return p;
        }
      } catch {}
    }
    return '';
  };

  let foundPath = findExistingAudioPath();

  if (!foundPath && targetNtMsgId && targetElementId && targetPeerUid && msgSvc && typeof msgSvc.getRichMediaElement === 'function') {
    for (const downType of [1, 0]) {
      const waiter = waitRichMediaDownload(targetNtMsgId, targetElementId, 6000);
      try {
        const ret = msgSvc.getRichMediaElement({
          fileModelId: '0',
          downSourceType: 0,
          downloadSourceType: 0,
          triggerType: 1,
          msgId: targetNtMsgId,
          chatType: targetChatType,
          peerUid: targetPeerUid,
          elementId: targetElementId,
          downloadType: downType,
          downType,
          thumbSize: 0,
        });
        if (ret && typeof ret.catch === 'function') ret.catch(() => {});
      } catch (err) {
        emitLog('warn', `getRichMediaElement(ptt,${downType}) threw: ${err?.message || err}`);
      }
      const dlPath = await waiter;
      if (dlPath && fs.existsSync(dlPath) && fs.statSync(dlPath).size > 16) {
        foundPath = dlPath;
        break;
      }
      foundPath = findExistingAudioPath();
      if (foundPath) break;
    }
  }

  const cleanUrl = safeStr(url).trim();
  if (!foundPath && (cleanUrl.startsWith('http://') || cleanUrl.startsWith('https://'))) {
    try {
      const resp = await fetch(cleanUrl, { signal: AbortSignal.timeout(10_000) });
      if (resp.ok) {
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.length > 16 && buf.length <= 25 * 1024 * 1024) {
          const ext = path.extname(baseName) || '.amr';
          const outRaw = path.join(mediaCacheDir, `raw_ptt_${safeStr(targetNtMsgId || lookupId || Date.now())}${ext}`);
          fs.writeFileSync(outRaw, buf);
          foundPath = outRaw;
        }
      }
    } catch {}
  }

  transcript = (await asrPromise) || transcript;

  if (!foundPath && !transcript) {
    return { ok: false, error: `无法下载或识别语音 (msg_id=${lookupId || 'unknown'})` };
  }

  let sizeBytes = 0;
  try { if (foundPath) sizeBytes = fs.statSync(foundPath).size; } catch {}

  return {
    ok: true,
    kind: 'voice',
    localPath: foundPath,
    fileName: resolvedName,
    sizeBytes,
    duration: resolvedDuration,
    transcript,
  };
}

async function fetchGroupHistory(groupIdStr, { maxMessages = 400, maxPages = 20 } = {}) {
  if (!msgSvc) return { ok: false, error: 'MsgService not ready', messages: [] };
  const gid = safeStr(groupIdStr).trim();
  if (!/^\d+$/.test(gid)) return { ok: false, error: 'Invalid groupId', messages: [] };

  const peer = { chatType: 2, peerUid: gid, guildId: '' };
  const byNtId = new Map();

  const extractList = (res) => {
    if (Array.isArray(res)) return res;
    if (Array.isArray(res?.msgList)) return res.msgList;
    if (Array.isArray(res?.result?.msgList)) return res.result.msgList;
    return [];
  };

  const ingestPage = (records) => {
    let added = 0;
    for (const rec of records) {
      const id = safeStr(rec?.msgId).trim();
      if (!id || byNtId.has(id)) continue;
      byNtId.set(id, rec);
      added += 1;
    }
    return added;
  };

  // Page 1: fetch latest messages in group
  let firstBatch = [];
  if (typeof msgSvc.getAioFirstViewLatestMsgs === 'function') {
    try {
      firstBatch = extractList(await msgSvc.getAioFirstViewLatestMsgs(peer, 30));
    } catch (err) {
      emitLog('warn', `getAioFirstViewLatestMsgs(${gid}) failed: ${err?.message || err}`);
    }
  }
  if (firstBatch.length === 0 && typeof msgSvc.getMsgsIncludeSelf === 'function') {
    try {
      firstBatch = extractList(await msgSvc.getMsgsIncludeSelf(peer, '0', 30, true));
    } catch (err) {
      emitLog('warn', `getMsgsIncludeSelf(${gid}, 0) failed: ${err?.message || err}`);
    }
  }
  ingestPage(firstBatch);

  let queryOrder = true;
  for (let page = 1; page < maxPages && byNtId.size < maxMessages; page += 1) {
    if (byNtId.size === 0) break;
    const allSorted = [...byNtId.values()].sort((a, b) => {
      const sa = BigInt(safeStr(a.msgSeq || '0') || '0');
      const sb = BigInt(safeStr(b.msgSeq || '0') || '0');
      if (sa !== sb) return sa < sb ? -1 : 1;
      return (Number(a.msgTime) || 0) - (Number(b.msgTime) || 0);
    });
    const oldest = allSorted[0];
    const oldestMsgId = safeStr(oldest?.msgId).trim();
    const oldestSeq = BigInt(safeStr(oldest?.msgSeq || '0') || '0');
    let added = 0;

    if (oldestMsgId && typeof msgSvc.getMsgsIncludeSelf === 'function') {
      try {
        let batch = extractList(await msgSvc.getMsgsIncludeSelf(peer, oldestMsgId, 30, queryOrder));
        added = ingestPage(batch);
        if (added === 0 && page === 1) {
          queryOrder = !queryOrder;
          batch = extractList(await msgSvc.getMsgsIncludeSelf(peer, oldestMsgId, 30, queryOrder));
          added = ingestPage(batch);
        }
      } catch (err) {
        emitLog('warn', `getMsgsIncludeSelf page ${page} failed: ${err?.message || err}`);
      }
    }

    if (added === 0 && oldestSeq > 1n && typeof msgSvc.getMsgsBySeqAndCount === 'function') {
      const targetSeq = String(oldestSeq - 1n);
      for (const orderFlag of [true, false]) {
        try {
          const batch = extractList(await msgSvc.getMsgsBySeqAndCount(peer, targetSeq, 30, orderFlag, false));
          added = ingestPage(batch);
          if (added > 0) break;
        } catch {}
      }
    }

    if (added === 0) break;
  }

  const ordered = [...byNtId.values()].sort((a, b) => {
    const ta = Number(a.msgTime) || 0;
    const tb = Number(b.msgTime) || 0;
    if (ta !== tb) return ta - tb;
    const sa = BigInt(safeStr(a.msgSeq || '0') || '0');
    const sb = BigInt(safeStr(b.msgSeq || '0') || '0');
    return sa < sb ? -1 : (sa > sb ? 1 : 0);
  });

  const messages = [];
  for (const rec of ordered) {
    const evt = ntRecordToOneBotEvent(rec, { selfUin, uinUidMap, msgCache });
    if (!evt || evt.post_type === 'notice') continue;
    const parsed = parseOneBotMessage(evt, selfUin);
    messages.push({
      ntMsgId: safeStr(rec.msgId),
      msgSeq: safeStr(rec.msgSeq || '0'),
      messageId: String(evt.message_id),
      time: Number(evt.time) || 0,
      tsMs: (Number(evt.time) || 0) * 1000,
      userId: String(evt.user_id || ''),
      senderName: String(evt.sender?.card || evt.sender?.nickname || evt.user_id || ''),
      isSelf: evt.post_type === 'message_sent' || (Boolean(selfUin) && String(evt.user_id) === String(selfUin)),
      content: parsed.content,
      replyToMsgId: parsed.replyToMsgId,
      media: parsed.media,
    });
  }

  return { ok: true, groupId: gid, count: messages.length, messages };
}

function normalizeNtRichMediaPath(rawPath) {
  const s = safeStr(rawPath).trim();
  if (!s) return '';
  if (path.isAbsolute(s)) return s;
  return path.resolve(accountsRootDir, selfUin || '', s);
}

function discoverFallbackNtPicDir(subDir = 'Ori') {
  const now = new Date();
  const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  if (selfUin) {
    try {
      const acctDir = path.join(accountsRootDir, selfUin);
      const ntDir = fs.readdirSync(acctDir, { withFileTypes: true }).find((d) => d.isDirectory() && d.name.startsWith('nt_qq_'));
      if (ntDir) {
        return path.join(acctDir, ntDir.name, 'nt_data', 'Pic', ym, subDir);
      }
    } catch {}
  }
  return path.join(mediaCacheDir, 'nt_pic', ym, subDir);
}

function ensureDirAndCopy(srcPath, dstPath) {
  const dir = path.dirname(dstPath);
  try { wrapper?.NodeQQNTWrapperUtil?.makeDirByPath?.(dir); } catch {}
  fs.mkdirSync(dir, { recursive: true });
  let copied = false;
  try {
    if (typeof wrapper?.NodeQQNTWrapperUtil?.copyFile === 'function') {
      copied = Boolean(wrapper.NodeQQNTWrapperUtil.copyFile(srcPath, dstPath));
    }
  } catch {}
  if (!copied || !fs.existsSync(dstPath) || fs.statSync(dstPath).size === 0) {
    fs.copyFileSync(srcPath, dstPath);
  }
}

async function stageImageForNtSend(srcPath, { useDelExif = false } = {}) {
  const buf = fs.readFileSync(srcPath);
  const info = readImageInfo(buf, srcPath);
  let md5 = info.md5HexStr.toLowerCase();
  try {
    if (typeof wrapper?.NodeQQNTWrapperUtil?.genFileMd5Hex === 'function') {
      const nativeMd5 = safeStr(wrapper.NodeQQNTWrapperUtil.genFileMd5Hex(srcPath)).trim().toLowerCase();
      if (/^[0-9a-f]{32}$/.test(nativeMd5)) md5 = nativeMd5;
    }
  } catch {}

  let workingSrc = srcPath;
  let ntOriPath = '';
  const fileName = `${md5}.${info.ext}`;

  if (useDelExif && msgSvc && typeof msgSvc.copyFileWithDelExifInfo === 'function') {
    try {
      const cpRes = await msgSvc.copyFileWithDelExifInfo(srcPath, 0);
      emitLog('info', `[PicSend] copyFileWithDelExifInfo completed`);
      const candidatePath = normalizeNtRichMediaPath(cpRes?.newPicPath || cpRes?.filePath || '');
      if (candidatePath && fs.existsSync(candidatePath) && fs.statSync(candidatePath).size > 0) {
        workingSrc = candidatePath;
        ntOriPath = candidatePath;
      }
      const newMd5 = safeStr(cpRes?.md5 || cpRes?.md5HexStr || '').trim().toLowerCase();
      if (/^[0-9a-f]{32}$/.test(newMd5)) md5 = newMd5;
    } catch (err) {
      emitLog('warn', `[PicSend] copyFileWithDelExifInfo failed: ${err?.message || err}`);
    }
  }

  const queryRichPath = (downloadType, thumbSize) => {
    if (msgSvc && typeof msgSvc.getRichMediaFilePathForGuild === 'function') {
      try {
        const res = msgSvc.getRichMediaFilePathForGuild({
          elementType: 2,
          elementSubType: 0,
          md5HexStr: md5,
          fileName: `${md5}.${info.ext}`,
          downloadType,
          thumbSize,
          file_uuid: '',
          needCreate: true,
        });
        const norm = normalizeNtRichMediaPath(res);
        if (norm) return norm;
      } catch (err) {
        emitLog('warn', `[PicSend] getRichMediaFilePathForGuild(dt=${downloadType},ts=${thumbSize}) failed: ${err?.message || err}`);
      }
    }
    if (downloadType === 1 && msgSvc && typeof msgSvc.getRichMediaFilePathForMobileQQSend === 'function') {
      try {
        const res = msgSvc.getRichMediaFilePathForMobileQQSend(md5);
        const norm = normalizeNtRichMediaPath(res);
        if (norm) return norm;
      } catch {}
    }
    return '';
  };

  if (!ntOriPath) {
    ntOriPath = queryRichPath(1, 0) || path.join(discoverFallbackNtPicDir('Ori'), `${md5}.${info.ext}`);
  }
  ensureDirAndCopy(workingSrc, ntOriPath);

  const thumb720Path = queryRichPath(2, 720) || path.join(discoverFallbackNtPicDir('Thumb'), `${md5}_720.jpg`);
  const thumb0Path = queryRichPath(2, 0) || path.join(discoverFallbackNtPicDir('Thumb'), `${md5}_0.jpg`);
  fs.mkdirSync(path.dirname(thumb720Path), { recursive: true });
  let madeThumb = false;
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sips')) {
    try {
      execFileSync('/usr/bin/sips', ['-Z', '720', '-s', 'format', 'jpeg', '-s', 'formatOptions', '80', ntOriPath, '--out', thumb720Path], {
        timeout: 6000,
        stdio: 'ignore',
        env: buildCleanSubprocessEnv(),
      });
      madeThumb = fs.existsSync(thumb720Path) && fs.statSync(thumb720Path).size > 0;
    } catch {}
  }
  if (!madeThumb) {
    ensureDirAndCopy(ntOriPath, thumb720Path);
  }
  if (thumb0Path && thumb0Path !== thumb720Path) {
    ensureDirAndCopy(thumb720Path, thumb0Path);
  }

  let thumbFileSize = 0;
  try { thumbFileSize = fs.statSync(thumb720Path).size; } catch {}
  const thumbPaths = new Map([
    [0, thumb0Path || thumb720Path],
    [720, thumb720Path],
  ]);

  emitLog(
    'info',
    `[PicSend] staged md5=${md5} ${info.picWidth}x${info.picHeight} size=${info.fileSize} ori=${ntOriPath} thumb=${thumb720Path} (${thumbFileSize}B)`
  );

  return {
    resolvedPath: ntOriPath,
    thumbPaths,
    thumbFileSize,
    md5HexStr: md5,
    original: false,
  };
}

function sendWsJson(obj) {
  if (ws && wsConnected && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(obj));
    } catch {}
  }
}

async function handleOneBotAction(packet) {
  const action = String(packet.action || '');
  const params = packet.params || {};
  const echo = packet.echo;
  const replyOk = (data = {}) => sendWsJson({ status: 'ok', retcode: 0, data, ...(echo !== undefined ? { echo } : {}) });
  const replyErr = (retcode, wording) => sendWsJson({ status: 'failed', retcode, data: null, wording, ...(echo !== undefined ? { echo } : {}) });

  try {
    if (action === 'get_login_info') {
      return replyOk({ user_id: Number(selfUin) || 0, nickname: selfNick || selfUin });
    }
    if (action === 'get_status') {
      const good = Boolean(sessionActivated && msfOnline && !kickedOffline);
      return replyOk({ online: good, good });
    }
    if (action === 'get_group_list') {
      if (groups.length === 0) await refreshGroupList(true);
      return replyOk(groups.map((g) => ({
        group_id: Number(g.groupId) || 0,
        group_name: g.groupName,
        member_count: g.memberCount,
        max_member_count: g.maxMember,
      })));
    }
    if (action === 'get_group_member_list') {
      const members = await fetchGroupMembersForOneBot(safeStr(params.group_id));
      return replyOk(members);
    }
    if (action === 'send_group_msg' || action === 'send_private_msg') {
      if (!msgSvc) return replyErr(100, 'MsgService not ready');
      const isGroup = action === 'send_group_msg';
      const targetId = safeStr(isGroup ? params.group_id : params.user_id);
      if (!/^\d+$/.test(targetId)) return replyErr(400, 'Invalid target ID');

      // Pre-resolve any @mention targets to NTQQ uids
      const segs = Array.isArray(params.message) ? params.message : [];
      if (isGroup) {
        for (const seg of segs) {
          if (seg?.type === 'at' && seg?.data?.qq && seg.data.qq !== 'all') {
            await ensureUidForUin(safeStr(seg.data.qq), { groupIdStr: targetId });
          }
        }
      }

      const peerUid = isGroup ? targetId : await ensureUidForUin(targetId);
      if (!peerUid) return replyErr(404, `Could not resolve NTQQ uid for user ${targetId}`);

      const prepareSegmentsForSend = async (rawMsg, { useDelExif = false } = {}) => {
        if (!Array.isArray(rawMsg)) return rawMsg;
        const out = [];
        for (const seg of rawMsg) {
          if (seg?.type !== 'image') {
            out.push(seg);
            continue;
          }
          let srcPath = safeStr(seg?.data?.path || seg?.data?.file || '').trim();
          if (srcPath.startsWith('file://')) {
            try { srcPath = new URL(srcPath).pathname; } catch { srcPath = srcPath.slice('file://'.length); }
          }
          if (!srcPath || !fs.existsSync(srcPath)) {
            out.push(seg);
            continue;
          }
          try {
            const staged = await stageImageForNtSend(srcPath, { useDelExif });
            out.push({
              ...seg,
              data: {
                ...(seg.data || {}),
                path: srcPath,
                resolvedPath: staged.resolvedPath,
                thumbPaths: staged.thumbPaths,
                thumbFileSize: staged.thumbFileSize,
                md5HexStr: staged.md5HexStr,
                original: staged.original,
              },
            });
          } catch (err) {
            emitLog('warn', `[PicSend] stageImageForNtSend failed: ${err?.message || err}`);
            out.push({ ...seg, data: { ...(seg.data || {}), path: srcPath } });
          }
        }
        return out;
      };

      const hasImageSeg = Array.isArray(params.message) && params.message.some((s) => s?.type === 'image');
      const preparedMessage = await prepareSegmentsForSend(params.message, { useDelExif: false });

      const elements = oneBotSegmentsToNtElements(preparedMessage, {
        uinUidMap,
        msgCache,
        memberNameMap,
      });
      if (elements.length === 0) return replyErr(400, 'Empty message elements');

      const peer = { chatType: isGroup ? 2 : 1, peerUid, guildId: '' };
      let sendRes;
      try {
        sendRes = await sendMsgWithAck(peer, elements);
      } catch (err) {
        const errMsg = safeStr(err?.message || err);
        const withoutReply = elements.filter((e) => e.elementType !== 7);
        if (elements.some((e) => e.elementType === 7) && withoutReply.length > 0 && /Invalid argument/i.test(errMsg)) {
          emitLog('warn', `sendMsg rejected replyElement (${errMsg}); retrying without quote-reply.`);
          sendRes = await sendMsgWithAck(peer, withoutReply);
        } else {
          throw err;
        }
      }
      if (sendRes && sendRes.result !== undefined && Number(sendRes.result) !== 0) {
        const withoutReply = elements.filter((e) => e.elementType !== 7);
        if (elements.some((e) => e.elementType === 7) && withoutReply.length > 0) {
          emitLog('warn', `sendMsg returned result=${sendRes.result} with replyElement; retrying without quote-reply.`);
          sendRes = await sendMsgWithAck(peer, withoutReply);
        } else if (hasImageSeg && msgSvc && typeof msgSvc.copyFileWithDelExifInfo === 'function') {
          emitLog('warn', `[PicSend] first send failed (result=${sendRes.result} ${sendRes.errMsg || ''}); retrying with copyFileWithDelExifInfo.`);
          const retryMsg = await prepareSegmentsForSend(params.message, { useDelExif: true });
          const retryEls = oneBotSegmentsToNtElements(retryMsg, { uinUidMap, msgCache, memberNameMap });
          if (retryEls.length > 0) {
            sendRes = await sendMsgWithAck(peer, retryEls);
          }
        }
      }
      if (sendRes && sendRes.result !== undefined && Number(sendRes.result) !== 0) {
        return replyErr(Number(sendRes.result), safeStr(sendRes.errMsg || 'sendMsg failed'));
      }
      const cached = msgCache.put({
        ntMsgId: safeStr(sendRes?.msgId || `local_${Date.now()}`),
        chatType: peer.chatType,
        peerUid,
        msgSeq: safeStr(sendRes?.msgSeq || '0'),
        senderUin: selfUin,
        senderUid: selfUid,
        msgTime: String(Math.floor(Date.now() / 1000)),
      });
      persistMsgIdCounter();
      return replyOk({ message_id: cached.shortId });
    }
    if (action === 'get_forward_msg') {
      if (!msgSvc) return replyErr(100, 'MsgService not ready');
      const entry = msgCache.resolve(params.id || params.message_id);
      if (!entry || !entry.ntMsgId) return replyErr(404, 'Forward message not found in cache');
      const multiRes = await msgSvc.getMultiMsg(
        { chatType: entry.chatType, peerUid: entry.peerUid, guildId: '' },
        entry.ntMsgId,
        entry.ntMsgId
      );
      const rawMsgs = Array.isArray(multiRes?.msgList) ? multiRes.msgList : [];
      const converted = rawMsgs.map((rec) => {
        const evt = ntRecordToOneBotEvent(rec, { selfUin, uinUidMap, msgCache });
        return evt ? {
          time: evt.time,
          sender: evt.sender,
          message: evt.message,
          content: evt.raw_message,
        } : null;
      }).filter(Boolean);
      return replyOk({ messages: converted });
    }
    if (action === 'get_msg_image') {
      const imgRes = await resolveAndResizeImage(params);
      if (!imgRes.ok) return replyErr(404, safeStr(imgRes.error || 'Image not found'));
      return replyOk(imgRes);
    }
    if (action === 'get_msg_file') {
      const fileRes = await resolveAndParseFile(params);
      if (!fileRes.ok) return replyErr(404, safeStr(fileRes.error || 'File not readable'));
      return replyOk(fileRes);
    }
    if (action === 'get_msg_audio') {
      const audioRes = await resolveAndDownloadAudio(params);
      if (!audioRes.ok) return replyErr(404, safeStr(audioRes.error || 'Audio not available'));
      return replyOk(audioRes);
    }
    if (action === 'get_group_msg_history') {
      const hist = await fetchGroupHistory(safeStr(params.group_id || params.groupId), {
        maxMessages: Number(params.count || params.maxMessages) || 200,
        maxPages: Number(params.maxPages) || 15,
      });
      if (!hist.ok) return replyErr(500, safeStr(hist.error || 'Failed to fetch history'));
      return replyOk(hist);
    }
    if (action === 'group_poke' || action === 'friend_poke') {
      emitLog('info', `Gracefully acknowledged ${action} (native wrapper fallback).`);
      return replyOk({});
    }
    return replyErr(404, `Unsupported OneBot action: ${action}`);
  } catch (err) {
    emitLog('error', `Action ${action} error: ${err?.message || err}`);
    return replyErr(500, safeStr(err?.message || err));
  }
}

async function runActiveSessionSelfCheck({ autoHeal = true } = {}) {
  lastSelfCheckAtMs = Date.now();
  if (shuttingDown || !sessionActivated || kickedOffline) {
    lastSelfCheckOk = Boolean(sessionActivated && msfOnline && !kickedOffline);
    reportStatus();
    return {
      ok: lastSelfCheckOk,
      state,
      msfOnline,
      wsConnected,
      kickedOffline,
    };
  }

  try {
    if (autoHeal && msgSvc && typeof msgSvc.startMsgSync === 'function') {
      try { msgSvc.startMsgSync(); } catch {}
    }
    if (autoHeal && profileSvc && typeof profileSvc.getUserSimpleInfo === 'function' && selfUid) {
      try { profileSvc.getUserSimpleInfo(true, [selfUid]); } catch {}
    }
    if (loginSvc && typeof loginSvc.getLoginList === 'function') {
      let timeout;
      try {
        await Promise.race([
          loginSvc.getLoginList(),
          new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error('Login service probe timed out')), 3000);
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    }
    if (autoHeal && !wsConnected) {
      connectReverseWs();
    }
    if (autoHeal && !msfOnline && !msfRecoveryTimer) {
      msfRecoveryTimer = setTimeout(() => {
        msfRecoveryTimer = null;
        if (!msfOnline && sessionActivated && !kickedOffline && !shuttingDown) {
          emitLog('warn', 'Self-check detected MSF still offline; requesting daemon session recovery.');
          ipcSend({ type: 'msf_reconnect_needed', uin: selfUin });
        }
      }, 25_000);
      msfRecoveryTimer.unref?.();
    }
    lastSelfCheckOk = Boolean(msfOnline && !kickedOffline);
  } catch (err) {
    lastSelfCheckOk = false;
    emitLog('warn', `Active session self-check warning: ${err?.message || err}`);
  }
  reportStatus();
  return {
    ok: lastSelfCheckOk,
    state,
    msfOnline,
    wsConnected,
    kickedOffline,
  };
}

function connectReverseWs() {
  if (shuttingDown || !sessionActivated || kickedOffline) return;
  disconnectReverseWs();

  const u = new URL(reverseWsUrl);
  if (reverseWsToken) {
    u.searchParams.set('access_token', reverseWsToken);
  }
  const targetUrl = u.toString();

  emitLog('info', `Connecting OneBot v11 Reverse WS: ${reverseWsUrl}`);
  const headers = {
    'X-Self-ID': selfUin,
    'X-Client-Role': 'Universal',
    ...(reverseWsToken ? { Authorization: `Bearer ${reverseWsToken}` } : {}),
  };

  let sock;
  try {
    // Node 25 built-in WebSocket supports optional { headers } init object.
    sock = new WebSocket(targetUrl, { headers });
  } catch {
    sock = new WebSocket(targetUrl);
  }
  ws = sock;
  const connectTimeout = setTimeout(() => {
    if (ws === sock && !wsConnected) {
      emitLog('warn', 'Reverse WS handshake timed out, retrying.');
      connectReverseWs();
    }
  }, 10_000);
  connectTimeout.unref?.();

  sock.addEventListener('open', () => {
    clearTimeout(connectTimeout);
    if (ws !== sock) return;
    wsConnected = true;
    emitLog('info', `OneBot Reverse WS connected as QQ ${selfUin}`);
    sendWsJson({
      time: Math.floor(Date.now() / 1000),
      self_id: Number(selfUin) || 0,
      post_type: 'meta_event',
      meta_event_type: 'lifecycle',
      sub_type: 'connect',
    });
    if (wsHeartbeatTimer) clearInterval(wsHeartbeatTimer);
    wsHeartbeatTimer = setInterval(() => {
      const healthy = Boolean(sessionActivated && msfOnline && !kickedOffline);
      sendWsJson({
        time: Math.floor(Date.now() / 1000),
        self_id: Number(selfUin) || 0,
        post_type: 'meta_event',
        meta_event_type: 'heartbeat',
        status: { online: healthy, good: healthy },
        interval: 5000,
      });
    }, 5000);
    wsHeartbeatTimer.unref?.();
    reportStatus();
  });

  sock.addEventListener('message', (evt) => {
    if (ws !== sock) return;
    try {
      const packet = JSON.parse(String(evt.data));
      if (packet && typeof packet.action === 'string') {
        void handleOneBotAction(packet);
      }
    } catch {}
  });

  const onClose = () => {
    clearTimeout(connectTimeout);
    if (ws !== sock) return;
    ws = null;
    wsConnected = false;
    if (wsHeartbeatTimer) {
      clearInterval(wsHeartbeatTimer);
      wsHeartbeatTimer = null;
    }
    reportStatus();
    if (!shuttingDown && sessionActivated) {
      wsReconnectTimer = setTimeout(connectReverseWs, 3500);
      wsReconnectTimer.unref?.();
    }
  };

  sock.addEventListener('close', onClose);
  sock.addEventListener('error', () => {
    if (wsConnected) emitLog('warn', 'OneBot Reverse WS socket error; will reconnect.');
  });
}

async function activateSession(loginInfo = {}) {
  if (activatingSession || sessionActivated) return;
  clearQuickLoginTimer();
  activatingSession = true;
  try {
    const infoObj = (typeof loginInfo === 'string' || typeof loginInfo === 'number')
      ? { uin: String(loginInfo) }
      : (loginInfo || {});
    let uin = safeStr(infoObj.uin || infoObj.mainAccount || lastQuickLoginAttemptUin || selfUin);
    let uid = safeStr(infoObj.uid || selfUid);
    let nick = safeStr(infoObj.nickName || infoObj.nickname || selfNick);

    if (!uid || !uin) {
      const list = await refreshLoginList();
      const matched = list.find((a) => (uin && a.uin === uin) || (uid && a.uid === uid)) || list[0];
      if (matched) {
        if (!uin) uin = matched.uin;
        if (!uid) uid = matched.uid;
        if (!nick) nick = matched.nickName;
      }
    }

    if (!uin || !uid) {
      throw new Error(`登录回调缺少 UIN/UID (uin=${uin || 'empty'}, uid=${uid || 'empty'})`);
    }

    selfUin = uin;
    selfUid = uid;
    selfNick = nick || uin;
    avatarUrl = `https://q1.qlogo.cn/g?b=qq&nk=${selfUin}&s=100`;
    uinUidMap.remember(selfUin, selfUid);
    lastQr = null;
    saveLastLogin({ uin: selfUin, uid: selfUid, nickName: selfNick });

    const accountDir = path.join(accountsRootDir, selfUin);
    fs.mkdirSync(accountDir, { recursive: true });

    setState('session_init', `正在启动 QQ ${selfUin} 的消息会话内核...`);

    const wrapSafeAdapter = (base) => pin(new Proxy(base, {
      has: () => true,
      get(target, prop) {
        if (prop in target) return target[prop];
        if (typeof prop !== 'string' || prop === 'then') return undefined;
        return () => {};
      },
    }));

    const dependAdapter = wrapSafeAdapter({
      onSendOidbReq: () => {},
      onSendSSOReq: () => {},
      onReadFeedCntInfo: () => {},
      onMSFStatusChange: (status) => {
        const code = Number(status);
        emitLog('info', `MSF status changed: ${status}`);
        if (code === 1) {
          msfOnline = true;
          kickedOffline = false;
          clearMsfRecoveryTimer();
          if (sessionActivated && !shuttingDown) {
            if (state !== 'online') {
              lastError = '';
              setState('online', `已上线 · QQ ${selfUin} (${selfNick})`);
            }
            if (!wsConnected) {
              connectReverseWs();
            }
          }
        } else if (code === 0 || code === 2) {
          // macOS QQ 6.9.71 emits status=0 on MSF disconnect; QQNT 9.9.37 emits status=2.
          if (sessionActivated && !kickedOffline && !shuttingDown) {
            msfOnline = false;
            setState('reconnecting', `腾讯 MSF 连接已断开，正在尝试自动重连 QQ ${selfUin}...`);
            if (!msfRecoveryTimer) {
              msfRecoveryTimer = setTimeout(() => {
                msfRecoveryTimer = null;
                if (!msfOnline && sessionActivated && !kickedOffline && !shuttingDown) {
                  emitLog('warn', `MSF remained offline (status=${code}) for 25s; requesting daemon session recovery.`);
                  ipcSend({ type: 'msf_reconnect_needed', uin: selfUin });
                }
              }, 25_000);
              msfRecoveryTimer.unref?.();
            }
          }
        }
      },
      onMSFSsoError: (code, msg) => {
        emitLog('warn', `MSF SSO error ${code}: ${msg}`);
      },
    });
    const dispatchAdapter = wrapSafeAdapter({
      dispatchRequest: () => {},
      dispatchCall: () => {},
      dispatchCallWithJson: () => {},
    });
    const sessionListener = wrapSafeAdapter({
      onSessionInitComplete: (errCode) => {
        emitLog('info', `onSessionInitComplete errCode=${errCode}`);
        if (Number(errCode) !== 0) {
          lastError = `会话初始化返回错误码 ${errCode}`;
          setState('error', lastError);
          return;
        }
        try {
          msgSvc = pin(session.getMsgService());
          groupSvc = pin(session.getGroupService());
          uixSvc = pin(session.getUixConvertService());
          buddySvc = pin(session.getBuddyService());
          profileSvc = pin(session.getProfileService());

          const msgListener = pin(new Proxy({}, {
            has: () => true,
            get(_t, prop) {
              if (typeof prop !== 'string' || prop === 'then') return undefined;
              if (prop === 'onRecvMsg') {
                return (records) => {
                  const list = Array.isArray(records) ? records : [];
                  for (const rec of list) {
                    const isSelfRec = Number(rec?.sendType) === 1 || (selfUin && safeStr(rec?.senderUin) === selfUin);
                    if (isSelfRec) {
                      if (rec?.msgId) {
                        msgCache.put({
                          ntMsgId: rec.msgId,
                          chatType: rec.chatType,
                          peerUid: rec.peerUid,
                          msgSeq: rec.msgSeq,
                          senderUin: selfUin || safeStr(rec.senderUin),
                          senderUid: selfUid || safeStr(rec.senderUid),
                          msgTime: rec.msgTime,
                          raw: rec,
                        });
                      }
                      continue;
                    }
                    const evt = ntRecordToOneBotEvent(rec, { selfUin, uinUidMap, msgCache });
                    persistMsgIdCounter();
                    if (evt) {
                      sendWsJson(evt);
                    }
                  }
                };
              }
              if (prop === 'onAddSendMsg') {
                return (rec) => {
                  if (rec?.msgId) {
                    msgCache.put({
                      ntMsgId: rec.msgId,
                      chatType: rec.chatType,
                      peerUid: rec.peerUid,
                      msgSeq: rec.msgSeq,
                      senderUin: selfUin || safeStr(rec.senderUin),
                      senderUid: selfUid || safeStr(rec.senderUid),
                      msgTime: rec.msgTime,
                      raw: rec,
                    });
                  }
                  const pending = findMatchingPendingSend(rec, { allowPeerFallback: true });
                  if (pending) {
                    const recId = safeStr(rec?.msgId).trim();
                    const recSeq = safeStr(rec?.msgSeq || '0').trim();
                    if (recId && recId !== '0') pending.assignedMsgId = recId;
                    if (recSeq && recSeq !== '0') pending.assignedSeq = recSeq;
                    if (!pending.hasRichMedia && !pending.postQueueTimer) {
                      pending.postQueueTimer = setTimeout(() => {
                        settlePendingSend(pending, {
                          result: 0,
                          msgId: pending.assignedMsgId || (pending.msgId !== '0' ? pending.msgId : ''),
                          msgSeq: pending.assignedSeq || '0',
                        });
                      }, 1500);
                      pending.postQueueTimer.unref?.();
                    }
                  }
                };
              }
              if (prop === 'onMsgInfoListUpdate') {
                return (records) => {
                  const list = Array.isArray(records) ? records : [];
                  for (const rec of list) {
                    if (rec?.msgId && (msgCache.getByNtMsgId(rec.msgId) || Number(rec.sendType) === 1)) {
                      msgCache.put({
                        ntMsgId: rec.msgId,
                        chatType: rec.chatType,
                        peerUid: rec.peerUid,
                        msgSeq: rec.msgSeq,
                        senderUin: safeStr(rec.senderUin) || (Number(rec.sendType) === 1 ? selfUin : ''),
                        senderUid: safeStr(rec.senderUid) || (Number(rec.sendType) === 1 ? selfUid : ''),
                        msgTime: rec.msgTime,
                        raw: rec,
                      });
                    }
                    if (rec?.msgId && Array.isArray(rec?.elements)) {
                      const pttUpdate = rec.elements.find((e) => Number(e?.elementType) === 4 && e.pttElement);
                      if (pttUpdate?.pttElement) {
                        const pttTxt = safeStr(pttUpdate.pttElement.text).trim();
                        const tStatus = Number(pttUpdate.pttElement.translateStatus || 0);
                        if (pttTxt || tStatus >= 2) {
                          const key = safeStr(rec.msgId).trim();
                          const waiters = pendingPttTranslations.get(key);
                          if (waiters && waiters.length > 0) {
                            pendingPttTranslations.delete(key);
                            for (const w of waiters) {
                              clearTimeout(w.timer);
                              w.resolve(pttTxt);
                            }
                          }
                        }
                      }
                    }
                    const isSelfUpdate = Number(rec?.sendType) === 1 || (selfUin && safeStr(rec?.senderUin) === selfUin);
                    const pending = findMatchingPendingSend(rec, { allowPeerFallback: isSelfUpdate });
                    if (pending) {
                      const status = Number(rec?.sendStatus);
                      if (status === 2) {
                        settlePendingSend(pending, {
                          result: 0,
                          msgId: safeStr(rec?.msgId || pending.assignedMsgId || (pending.msgId !== '0' ? pending.msgId : '')),
                          msgSeq: safeStr(rec?.msgSeq || pending.assignedSeq || '0'),
                        });
                      } else if (status === 0) {
                        settlePendingSend(pending, {
                          result: -1,
                          errMsg: 'NTQQ sendStatus=0 (send failed)',
                        });
                      }
                    }
                  }
                };
              }
              if (prop === 'onSendMsgError') {
                return (...args) => {
                  const first = args[0];
                  const errCode = typeof first === 'number' ? first : Number(first?.errCode ?? first?.result ?? -1);
                  const errMsg = typeof args[1] === 'string'
                    ? args[1]
                    : safeStr(first?.errMsg || first?.errStr || `onSendMsgError(${errCode})`);
                  const rec = (typeof first === 'object' && first) ? first : (typeof args[2] === 'object' ? args[2] : {});
                  emitLog('warn', `onSendMsgError: code=${errCode} msg=${errMsg}`);
                  const pending = findMatchingPendingSend(rec, { allowPeerFallback: true });
                  if (pending) {
                    settlePendingSend(pending, { result: errCode || -1, errMsg });
                  }
                };
              }
              if (prop === 'onRichMediaUploadComplete') {
                return (info) => {
                  emitLog('info', `onRichMediaUploadComplete`);
                  const pending = findMatchingPendingSend(info, { allowPeerFallback: true });
                  if (pending) {
                    const code = Number(info?.result ?? info?.errCode ?? 0);
                    if (code !== 0) {
                      settlePendingSend(pending, {
                        result: code,
                        errMsg: safeStr(info?.errMsg || info?.msg || `Rich media upload failed (${code})`),
                      });
                    } else {
                      pending.uploadCompleted = true;
                    }
                  }
                };
              }
              if (prop === 'onRichMediaDownloadComplete') {
                return (info) => {
                  const mid = safeStr(info?.msgId).trim();
                  const eid = safeStr(info?.elementId || info?.msgElementId).trim();
                  const fpath = safeStr(info?.filePath || info?.savePath || '').trim();
                  if (!fpath) return;
                  for (const key of [`${mid}:${eid}`, `${mid}:`, mid]) {
                    const waiters = pendingMediaDownloads.get(key);
                    if (waiters && waiters.length > 0) {
                      pendingMediaDownloads.delete(key);
                      for (const w of waiters) {
                        clearTimeout(w.timer);
                        w.resolve(fpath);
                      }
                    }
                  }
                };
              }
              if (prop === 'onKickedOffLine') {
                return (info) => {
                  handleKickedOffline(info, 'msgListener');
                };
              }
              return () => {};
            },
          }));
          msgSvc.addKernelMsgListener(msgListener);

          const groupListener = pin(new Proxy({}, {
            has: () => true,
            get(_t, prop) {
              if (typeof prop !== 'string' || prop === 'then') return undefined;
              if (prop === 'onGroupListUpdate') {
                return (arg0, arg1) => {
                  const list = Array.isArray(arg1)
                    ? arg1
                    : (Array.isArray(arg0) ? arg0 : (Array.isArray(arg0?.groupList) ? arg0.groupList : []));
                  if (list.length > 0) {
                    groups = normalizeGroups(list);
                    reportStatus();
                  }
                };
              }
              return () => {};
            },
          }));
          groupSvc.addKernelGroupListener(groupListener);

          if (buddySvc && typeof buddySvc.addKernelBuddyListener === 'function') {
            try {
              const buddyListener = pin(new Proxy({}, {
                has: () => true,
                get(_t, prop) {
                  if (typeof prop !== 'string' || prop === 'then') return undefined;
                  if (prop === 'onBuddyListChange') {
                    return (categories) => {
                      ingestBuddyCategories(categories);
                    };
                  }
                  return () => {};
                },
              }));
              buddySvc.addKernelBuddyListener(buddyListener);
            } catch {}
          }

          if (typeof msgSvc.startMsgSync === 'function') {
            try {
              msgSvc.startMsgSync();
            } catch (err) {
              emitLog('warn', `startMsgSync skipped: ${err?.message || err}`);
            }
          }

          if (profileSvc && typeof profileSvc.getUserSimpleInfo === 'function') {
            try {
              profileSvc.getUserSimpleInfo(true, [selfUid]);
            } catch {}
          }

          sessionActivated = true;
          msfOnline = true;
          kickedOffline = false;
          clearMsfRecoveryTimer();
          lastError = '';
          lastSelfCheckAtMs = Date.now();
          lastSelfCheckOk = true;
          if (activeProbeTimer) clearInterval(activeProbeTimer);
          activeProbeTimer = setInterval(() => {
            void runActiveSessionSelfCheck();
          }, 90_000);
          activeProbeTimer.unref?.();
          setState('online', `已上线 · QQ ${selfUin} (${selfNick})`);
          void refreshLoginList();
          void refreshGroupList(true);
          void refreshBuddyList(true);
          connectReverseWs();
        } catch (err) {
          lastError = String(err?.message || err);
          emitLog('error', `Post-session init failed: ${lastError}`);
          setState('error', lastError);
        }
      },
      onOpentelemetryInit: () => {},
      onUserSecQualityChanged: () => {},
      onNTSessionCreate: () => {},
      onGProSessionCreate: () => {},
      onKickedOffLine: (info) => {
        handleKickedOffline(info, 'sessionListener');
      },
    });

    const mobileMediaRoot = path.join(accountDir, 'mobile_media');
    const mobilePicDir = path.join(mobileMediaRoot, 'pic');
    const mobileVideoDir = path.join(mobileMediaRoot, 'video');
    const mobilePttDir = path.join(mobileMediaRoot, 'ptt');
    const mobileFileDir = path.join(mobileMediaRoot, 'file');
    const mobileMarketDir = path.join(mobileMediaRoot, 'market');
    for (const d of [mobilePicDir, mobileVideoDir, mobilePttDir, mobileFileDir, mobileMarketDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    if (typeof wrapper.NodeIQQNTWrapperSession?.create === 'function') {
      session = pin(wrapper.NodeIQQNTWrapperSession.create());
    } else if (wrapper.NodeIQQNTStartupSessionWrapper) {
      startupSession = pin(
        typeof wrapper.NodeIQQNTStartupSessionWrapper.createWithModuleList === 'function'
          ? wrapper.NodeIQQNTStartupSessionWrapper.createWithModuleList(['nt'])
          : wrapper.NodeIQQNTStartupSessionWrapper.create()
      );
      const idMap = startupSession.getSessionIdList?.();
      const ntSessionId = (idMap instanceof Map ? idMap.get('nt') : idMap?.nt) || 'nt_1';
      session = pin(wrapper.NodeIQQNTWrapperSession.getNTWrapperSession(ntSessionId));
    } else if (typeof wrapper.NodeIQQNTWrapperSession?.getNTWrapperSession === 'function') {
      session = pin(wrapper.NodeIQQNTWrapperSession.getNTWrapperSession('nt_1'));
    }
    if (!session) {
      throw new Error('Failed to create NodeIQQNTWrapperSession instance');
    }

    session.init(
      {
        selfUin,
        selfUid,
        sysPath: accountDir,
        userPath: accountDir,
        gproDBName: 'gpro.db',
        desktopPathConfig: { account_path: accountDir },
        mobilePathConfig: {
          mobile_qq_pic_path: mobilePicDir,
          mobile_qq_video_path: mobileVideoDir,
          mobile_qq_ptt_path: mobilePttDir,
          mobile_qq_file_path: mobileFileDir,
          mobile_qq_market_path: mobileMarketDir,
        },
        extDataPath: accountDir,
        clientVer: qqInfo.version || '6.9.71-34958',
        a2: safeStr(infoObj.a2 || ''),
        d2: safeStr(infoObj.d2 || ''),
        d2Key: safeStr(infoObj.d2Key || ''),
        machineId,
        platform: 4,
        deviceType: 2,
        platVer: os.release(),
        appid: String(qqInfo.appid || '537290767'),
        rdeliveryConfig: {
          appKey: '',
          systemId: 0,
          appId: '',
          logicEnvironment: '',
          platform: 4,
          language: '',
          sdkVersion: '',
          userId: selfUin,
          appVersion: qqInfo.version || '6.9.71-34958',
          osVersion: os.release(),
          bundleId: '',
          serverUrl: '',
          fixedAfterHitKeys: [''],
        },
        defaultFileDownloadPath: accountDir,
        deviceInfo: {
          guid: machineId,
          buildVer: String(qqInfo.buildVersion || '34958'),
          localId: 2052,
          devName: os.hostname() || 'MacBook',
          devType: 'macOS',
          vendorName: 'Apple',
          osVer: os.release(),
          vendorOsName: 'macOS',
          setMute: false,
          vendorType: 0,
        },
        deviceConfig: '{"appearance":{"isSplitViewMode":true},"msg":{}}',
        useNewVerBuddyData: true,
      },
      dependAdapter,
      dispatchAdapter,
      sessionListener
    );
    if (startupSession && typeof startupSession.start === 'function') {
      startupSession.start();
    } else if (typeof session.startNT === 'function') {
      session.startNT(0);
    }
  } catch (err) {
    lastError = String(err?.message || err);
    emitLog('error', `activateSession failed: ${lastError}`);
    setState('error', lastError);
  } finally {
    activatingSession = false;
  }
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearMsfRecoveryTimer();
  if (activeProbeTimer) {
    clearInterval(activeProbeTimer);
    activeProbeTimer = null;
  }
  persistMsgIdCounter(true);
  if (loginListPoll) clearInterval(loginListPoll);
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
  if (wsHeartbeatTimer) clearInterval(wsHeartbeatTimer);
  if (ws) {
    try { ws.close(); } catch {}
    ws = null;
  }
  wsConnected = false;
  try { startupSession?.stop?.(); } catch {}
  try { session?.close?.(''); } catch {}
  try { session?.destroy?.(); } catch {}
  try { loginSvc?.destroy?.(); } catch {}
  try { engine?.destroy?.(); } catch {}
  process.exit(0);
}

process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });
process.on('uncaughtException', (err) => {
  lastError = String(err?.message || err);
  emitLog('error', `Uncaught exception: ${lastError}`);
  setState('error', lastError);
});
process.on('unhandledRejection', (err) => {
  lastError = String(err?.message || err);
  emitLog('error', `Unhandled rejection: ${lastError}`);
});

process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.cmd === 'get_qr') {
    forceQrRequest = true;
    clearQuickLoginTimer();
    requestQrCodeNow();
  } else if (msg.cmd === 'quick_login') {
    forceQrRequest = false;
    triggerQuickLogin(msg.uin, { fallbackToQrMs: 6500 });
  } else if (msg.cmd === 'refresh_groups') {
    void refreshGroupList(true);
  } else if (msg.cmd === 'group_history') {
    const reqId = safeStr(msg.reqId);
    void fetchGroupHistory(safeStr(msg.groupId), {
      maxMessages: Number(msg.maxMessages) || 400,
      maxPages: Number(msg.maxPages) || 20,
    }).then((res) => {
      ipcSend({ type: 'group_history_result', reqId, ...res });
    }).catch((err) => {
      ipcSend({ type: 'group_history_result', reqId, ok: false, error: safeStr(err?.message || err), messages: [] });
    });
  } else if (msg.cmd === 'logout') {
    void shutdown();
  } else if (msg.cmd === 'status') {
    reportStatus();
  } else if (msg.cmd === 'ping') {
    ipcSend({
      type: 'pong',
      reqId: safeStr(msg.reqId),
      tsMs: Date.now(),
      state,
      msfOnline,
      wsConnected,
    });
  } else if (msg.cmd === 'update_ws') {
    const nextUrl = safeStr(msg.reverseWsUrl).trim();
    const changed = Boolean(nextUrl && nextUrl !== reverseWsUrl) || (msg.reverseWsToken !== undefined && safeStr(msg.reverseWsToken) !== reverseWsToken);
    if (nextUrl) reverseWsUrl = nextUrl;
    if (msg.reverseWsToken !== undefined) reverseWsToken = safeStr(msg.reverseWsToken);
    if (sessionActivated && !kickedOffline && (changed || !wsConnected)) {
      connectReverseWs();
    }
    reportStatus();
  } else if (msg.cmd === 'reconnect_ws') {
    if (sessionActivated && !kickedOffline) {
      connectReverseWs();
    }
  } else if (msg.cmd === 'probe_session') {
    const reqId = safeStr(msg.reqId);
    void runActiveSessionSelfCheck({ autoHeal: msg.autoHeal !== false }).then((res) => {
      ipcSend({ type: 'probe_result', reqId, ...res });
    });
  }
});

async function bootstrap() {
  if (!qqInfo.wrapperPath || !fs.existsSync(qqInfo.wrapperPath)) {
    throw new Error(`未找到 wrapper.node: ${qqInfo.wrapperPath}`);
  }

  emitLog('info', `Loading native wrapper.node (${qqInfo.version}, appid=${qqInfo.appid})`);
  const mod = { exports: {} };
  process.dlopen(mod, qqInfo.wrapperPath, os.constants.dlopen.RTLD_NOW);
  wrapper = mod.exports;

  const globalAdapter = pin({
    onLog: (lvl, tag, msg) => {
      if (Number(lvl) >= 3 || /qr|login|err|fail|kick|offline|RMFile-Up|UploadPic|HandleElemUploadResult|rich media/i.test(`${tag} ${msg}`)) {
        emitLog(Number(lvl) >= 3 ? 'warn' : 'info', `[${tag}] ${String(msg).slice(0, 220)}`);
      }
    },
    fixPicImgType: () => {},
    onGetSrvCalTime: () => {},
    onShowErrUITips: (msg) => {
      emitLog('warn', `[UI Tip] ${msg}`);
    },
    onInstallFinished: () => {},
    onUpdateGeneralFlag: () => {},
    onGetOfflineMsg: () => {},
  });

  engine = pin(wrapper.NodeIQQNTWrapperEngine.get());
  const ok = engine.initWithDeskTopConfig(
    {
      platform_type: 4,
      app_type: 4,
      app_version: qqInfo.version || '6.9.71-34958',
      os_version: os.release(),
      use_xlog: false,
      qua: qqInfo.qua || 'V1_MAC_NQ_6.9.71_34958_GW_B',
      global_path_config: { desktopGlobalPath: globalDir },
      thumb_config: { maxSide: 324, minSide: 48, longLimit: 6, density: 2 },
    },
    globalAdapter
  );
  emitLog('info', `NodeIQQNTWrapperEngine.initWithDeskTopConfig -> ${ok}`);

  netSvc = pin(wrapper.NodeIQQNTWrapperNetwork.openNetworkService());

  loginSvc = pin(wrapper.NodeIKernelLoginService.get());
  const loginListener = pin(new Proxy({}, {
    has: () => true,
    get(_t, prop) {
      if (typeof prop !== 'string' || prop === 'then') return undefined;
      return (...args) => {
        if (prop === 'onLoginConnecting') {
          if (!sessionActivated && !lastQr) {
            setState('connecting', '正在连接腾讯登录服务器...');
          }
        } else if (prop === 'onLoginConnected') {
          loginConnected = true;
          ipcSend({ type: 'login_progress' });
          emitLog('info', 'MSF login server connected.');
          void (async () => {
            await refreshLoginList();
            if (sessionActivated || activatingSession) return;
            if (forceQrRequest || pendingQrRequest || config.autoRequestQr) {
              requestQrCodeNow();
              return;
            }
            const candidateUin = discoverSavedUin();
            if (candidateUin && !autoQuickLoginAttempted) {
              autoQuickLoginAttempted = true;
              emitLog('info', `Attempting auto quick-login for saved QQ ${candidateUin}...`);
              triggerQuickLogin(candidateUin, { fallbackToQrMs: 6500 });
              return;
            }
            if (!lastQr) {
              setState('ready', '已连接腾讯服务器，等待获取二维码或快速登录');
            }
          })();
        } else if (prop === 'onLoginDisConnected') {
          loginConnected = false;
          ipcSend({ type: 'login_progress' });
          emitLog('warn', 'MSF login server disconnected.');
        } else if (prop === 'onQRCodeGetPicture') {
          const data = args[0] || {};
          const rawB64 = safeStr(data.pngBase64QrcodeData);
          const pngDataUrl = rawB64.startsWith('data:image/')
            ? rawB64
            : `data:image/png;base64,${rawB64}`;
          const expireSecs = Number(data.expireTime) || 120;
          lastQr = {
            pngDataUrl,
            qrcodeUrl: safeStr(data.qrcodeUrl),
            expireAtMs: Date.now() + expireSecs * 1000,
            pollTimeInterval: Number(data.pollTimeInterval) || 2,
          };
          lastError = '';
          emitLog('info', `QR code ready (${rawB64.length} b64 chars, url=${lastQr.qrcodeUrl})`);
          setState('qr_ready', '请使用手机 QQ 扫描二维码');
        } else if (prop === 'onQRCodeSessionUserScaned') {
          const info = args[1] || args[0] || {};
          const nick = safeStr(info.nickName || info.nick || '');
          emitLog('info', `QR scanned by user ${nick}`);
          setState('qr_scanned', nick ? `已扫码 (${nick})，请在手机上点击确认登录` : '已扫码，请在手机 QQ 上点击确认登录');
        } else if (prop === 'onQRCodeLoginSucceed') {
          const info = args[0] || {};
          emitLog('info', `QR login succeeded! uin=${safeStr(info.uin || info.mainAccount)}`);
          setState('logging_in', '扫码确认成功，正在初始化会话...');
          void activateSession(info);
        } else if (prop === 'onUserLoggedIn') {
          const info = args[0] || {};
          emitLog('info', 'onUserLoggedIn');
          void activateSession(info);
        } else if (prop === 'onQRCodeSessionFailed') {
          const errMsg = safeStr(args[1] || args[0] || '二维码已过期，请刷新');
          emitLog('warn', `QR session failed: ${errMsg}`);
          lastQr = null;
          setState('qr_expired', errMsg);
        } else if (prop === 'onQRCodeSessionQuickLoginFailed') {
          clearQuickLoginTimer();
          const errMsg = safeStr(args[1] || args[0] || '快速登录失效，已切换至扫码登录');
          emitLog('warn', `Quick login failed: ${errMsg}`);
          lastError = errMsg;
          requestQrCodeNow();
        } else if (prop === 'onLoginFailed') {
          const info = args[0] || {};
          const errMsg = safeStr(info.additionalMessage || info.tipsContent || `登录失败 (${info.serverErrorCode ?? ''})`);
          emitLog('warn', `Login failed: ${errMsg}`);
          lastError = errMsg;
          setState('error', errMsg);
        } else if (prop === 'onKickedOffLine') {
          handleKickedOffline(args[0], 'loginListener');
        } else if (prop === 'onLogoutSucceed') {
          clearMsfRecoveryTimer();
          msfOnline = false;
          sessionActivated = false;
          disconnectReverseWs();
          setState('logged_out', '账号已退出登录');
        }
      };
    },
  }));

  loginSvc.addKernelLoginListener(loginListener);
  loginSvc.initConfig({
    machineId,
    appid: String(qqInfo.appid || '537290767'),
    platVer: os.release(),
    commonPath: globalDir,
    clientVer: qqInfo.version || '6.9.71-34958',
    hostName: os.hostname(),
  });
  loginSvc.connect();

  await refreshLoginList();
  loginListPoll = setInterval(() => {
    if (!sessionActivated) void refreshLoginList();
  }, 15_000);
  loginListPoll.unref?.();

  // Safety timeout: if MSF connected callback hasn't arrived yet, wait up to 5s then log.
  setTimeout(() => {
    if (!loginConnected && !sessionActivated) {
      emitLog('warn', 'Still waiting for MSF login server connection...');
    }
  }, 5000).unref?.();
}

bootstrap().catch((err) => {
  lastError = String(err?.message || err);
  emitLog('error', `Bootstrap failed: ${lastError}`);
  setState('error', lastError);
});
