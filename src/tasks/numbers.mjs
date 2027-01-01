// Fixed-format descriptive statistics. No evaluator, expression language
// or guessing dates, units, ranges, percentages and thousands separators.
const number = String.raw`[+-]?\d{1,12}(?:\.\d{1,8})?`;
const sequence = new RegExp('(?<![\\d.])' + number + '(?:(?:[,，、；;\\s]+)' + number + ')+(?![\\d.])', 'g');
const wanted = /平均(?:值|数)?|均值|中位数|求和|总和|合计|最大值|最小值|标准差|方差|极差|数值统计|这[些组]数/;

function rounded(n) {
  return Number(n.toFixed(8));
}

export function numberStats(query) {
  if (!wanted.test(query)) return null;
  const found = query.match(sequence);
  if (found?.length !== 1) return null;
  if (/^\d{1,3}(?:,\d{3})+$/.test(found[0]) || /[,，、；;]\s*[,，、；;]/.test(found[0])) return null;
  const rest = query.replace(found[0], '');
  if (/\d|[%％]|[.\/]|单位|日期|千克|公斤|摄氏|小时|公里|人民币|美元|厘米|毫升|万元|分钟|秒|(?:kg|km|cm|ms|g|usd)\b|附件|文件|表格|第[一二三四五六七八九十]|加权|分位|截尾|去掉|剔除/i.test(rest)) return null;
  const literals = found[0].split(/[,，、；;\s]+/);
  if (literals.length > 1000 || literals.some(s => !s)) return null;
  const xs = literals.map(Number).sort((a,b) => a - b);
  const n = xs.length;
  const mid = Math.floor(n / 2);
  // Sum the input decimals in fixed point; keep the total exact even for
  // cancellation and a long run of e.g. 0.1.
  const scale = 8;
  let total = 0n;
  for (const lit of literals) {
    const [whole, part = ''] = lit.split('.');
    total += BigInt(whole + part.padEnd(scale, '0'));
  }
  const padded = String(total < 0n ? -total : total).padStart(scale + 1, '0');
  const sum = (total < 0n ? '-' : '') + padded.slice(0, -scale) + ('.' + padded.slice(-scale)).replace(/0+$/, '').replace(/\.$/, '');
  const mean = Number(sum) / n;
  const out = { 个数: n, 合计: sum, 平均数: rounded(mean),
    中位数: rounded(n % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2),
    最小值: xs[0], 最大值: xs[n-1] };
  if (/极差/.test(query)) out.极差 = rounded(xs[n-1] - xs[0]);
  if (/标准差|方差/.test(query)) {
    const sample = /样本/.test(query);
    const variance = xs.reduce((v, x) => v + (x - mean) ** 2, 0) / (sample ? n - 1 : n);
    const prefix = sample ? '样本' : '总体';
    if (/标准差/.test(query)) out[prefix + '标准差'] = rounded(Math.sqrt(variance));
    if (/方差/.test(query)) out[prefix + '方差'] = rounded(variance);
  }
  return out;
}

export function formatNumberStats(values) {
  return Object.entries(values).map(([k,v]) => k + ' ' + v).join('，') + '。';
}
