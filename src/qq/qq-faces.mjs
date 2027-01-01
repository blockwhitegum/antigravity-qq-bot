// NTQQ sysface QDes (without the slash) -> QSid. Keep the outbound set
// small and explicit. A missing ID must never default to 0 (惊讶).
export const QQ_FACE_IDS = Object.freeze({
  微笑: '14', 偷笑: '20', 撇嘴: '1', 委屈: '106', 右哼哼: '103', 大哭: '9',
  流泪: '5', 疑问: '32', 惊讶: '0', 爱心: '66', 再见: '39', 笑哭: '182',
  调皮: '12', 呲牙: '13', 害羞: '6', 得意: '4', 赞: '76', 鼓掌: '99',
  拥抱: '49', 可爱: '21', 坏笑: '101', 我最美: '183', OK: '124', NO: '123',
});
export const MAX_QQ_FACES = 2;
const faceNames = new Map(Object.entries(QQ_FACE_IDS).map(([name, id]) => [id, name]));
// Recognize newer incoming faces without assuming the classic native send format.
const receiveOnly = new Map([['264', '捂脸']]);
const faceIds = new Map(Object.entries(QQ_FACE_IDS));
for (const [alias, name] of Object.entries({ 傲娇: '右哼哼', 哭泣: '大哭', 震惊: '惊讶' })) {
  faceIds.set(alias, QQ_FACE_IDS[name]);
}

export function faceMarker(id) {
  const key = String(id ?? '');
  return '[表情:' + (faceNames.get(key) ?? receiveOnly.get(key) ?? key) + ']';
}

// One code unit per face lets splitForQQ keep its newline and UTF-16 rules.
// Only recorded offsets carry meaning. A literal U+FFFC remains user text.
export function parseFaceMarkers(plain, remaining = MAX_QQ_FACES) {
  const faces = [];
  let text = '';
  let cursor = 0;
  for (const { index } of plain.matchAll(/\[{1,2}\s*(?:表情|CQ)\s*[:：]/gi)) {
    const match = /^\[(?:表情[:：]([^\r\n[\]]{1,12})|CQ:face,id=(\d{1,3}))\]/.exec(plain.slice(index));
    const key = match?.[1]?.trim() ?? match?.[2];
    const id = faceNames.has(key) ? key : faceIds.get(key);
    if (!id) return { error: 'Unknown face or CQ code. Use [表情:偷笑] or plain text.' };
    if (faces.length >= remaining) return { error: 'Use at most ' + MAX_QQ_FACES + ' QQ faces per qq_send.' };
    text += plain.slice(cursor, index);
    faces.push({ offset: text.length, id });
    text += '\ufffc';
    cursor = index + match[0].length;
  }
  return { text: text + plain.slice(cursor), faces };
}

export function faceBubble(chunk, faces, start) {
  const segments = [];
  let content = '';
  let cursor = 0;
  function appendText(text) {
    if (!text) return;
    segments.push({ type: 'text', data: { text } });
    content += text;
  }
  for (const { offset, id } of faces) {
    const at = offset - start;
    if (at < 0 || at >= chunk.length) continue;
    appendText(chunk.slice(cursor, at));
    segments.push({ type: 'face', data: { id } });
    content += faceMarker(id);
    cursor = at + 1;
  }
  appendText(chunk.slice(cursor));
  return { segments, content };
}
