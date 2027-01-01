// Keep launches strictly bound to known app identifiers. Names, window
// titles and arbitrary paths from chat never become launch arguments.
const targets = [
  ['Safari', 'com.apple.Safari', /Safari|苹果浏览器/i],
  ['Chrome', 'com.google.Chrome', /(?:Google\s*)?Chrome|谷歌浏览器/i],
  ['Edge', 'com.microsoft.edgemac', /(?:Microsoft\s*)?Edge(?:浏览器)?/i],
  ['Firefox', 'org.mozilla.firefox', /Firefox|火狐浏览器/i],
  ['音乐', 'com.apple.Music', /Apple\s*Music|苹果音乐|音乐(?:应用|播放器|App)/i],
  ['Spotify', 'com.spotify.client', /Spotify/i],
  ['网易云音乐', 'com.netease.163music', /网易云(?:音乐)?/],
  ['QQ音乐', 'com.tencent.QQMusicMac', /QQ\s*音乐/i],
  ['微信', 'com.tencent.xinWeChat', /微信|WeChat/i],
  ['QQ', 'com.tencent.qq', /\bQQ\b(?!\s*音乐)/i],
  ['邮件', 'com.apple.mail', /(?:打开|启动|切换到|切到|激活)\s*(?:邮件|Mail)/i],
  ['访达', 'com.apple.finder', /访达|Finder/i],
  ['备忘录', 'com.apple.Notes', /备忘录|Apple Notes/i],
  ['日历', 'com.apple.iCal', /日历|Calendar/i],
  ['计算器', 'com.apple.calculator', /Calculator|计算器/i],
  ['预览', 'com.apple.Preview', /Preview|预览(?:应用|程序|App)?/i],
  ['Pages', 'com.apple.iWork.Pages', /\bPages\b/i],
  ['Numbers', 'com.apple.iWork.Numbers', /\bNumbers\b/i],
  ['Keynote', 'com.apple.iWork.Keynote', /\bKeynote\b/i],
  ['Excel', 'com.microsoft.Excel', /\bExcel\b/i],
  ['Word', 'com.microsoft.Word', /\bWord\b/i],
  ['PowerPoint', 'com.microsoft.Powerpoint', /\bPowerPoint\b/i],
  ['地图', 'com.apple.Maps', /Apple\s*Maps|苹果地图|地图(?:应用|App)/i],
];

export function appTarget(text) {
  const matches = targets.filter(([, , re]) => re.test(text));
  if (matches.length !== 1) return null;
  const [[name, bundleId]] = matches;
  return { name, bundleId };
}

export function isKnownApp(app) {
  return targets.some(([name, bundleId]) => name === app?.name && bundleId === app?.bundleId);
}
