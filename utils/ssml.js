// 將用戶文字轉做安全嘅 SSML 內容：
// - escape XML 特殊字元（& < > " '）
// - 保留「魔法演繹」產生嘅 <say-as>（只限白名單屬性）
// - 將 --- 轉做長停頓、-- 轉做短停頓

const SAY_AS_PATTERN = /<say-as interpret-as="(cardinal|characters|ordinal|date)"(?: format="(ymd|mdy)")?>([\s\S]*?)<\/say-as>/g;
const PAUSE_PATTERN = /-{2,}/;

const LONG_PAUSE = '<break time="800ms"/>';
const SHORT_PAUSE = '<break time="400ms"/>';

function escapeXml(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function convertPauses(escapedText) {
  return escapedText.replace(/-{3,}/g, LONG_PAUSE).replace(/--/g, SHORT_PAUSE);
}

function toSsmlBody(text) {
  let body = '';
  let lastIndex = 0;

  for (const match of text.matchAll(SAY_AS_PATTERN)) {
    const [fullMatch, interpretAs, format, innerText] = match;
    body += convertPauses(escapeXml(text.slice(lastIndex, match.index)));
    const formatAttr = format ? ` format="${format}"` : '';
    body += `<say-as interpret-as="${interpretAs}"${formatAttr}>${escapeXml(innerText)}</say-as>`;
    lastIndex = match.index + fullMatch.length;
  }

  body += convertPauses(escapeXml(text.slice(lastIndex)));
  return body;
}

// 有魔法標籤或者停頓符號先需要用 SSML
function needsSsml(text) {
  return text.includes('<say-as') || PAUSE_PATTERN.test(text);
}

module.exports = { toSsmlBody, needsSsml };
