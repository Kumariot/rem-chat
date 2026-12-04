// mood.js — динамика состояния. Чистые функции, без ввода-вывода.
//
// Настроение и отношение считает сама модель: она понимает смысл обмена лучше
// любых ключевых слов. Терпение, наоборот, считается здесь механически — оно
// падает от того, КАК с ней говорят, а не от того, о чём.

const fs = require('fs');
const path = require('path');

const MAX_STEP = 15; // сколько пунктов состояние может пройти за один ход
const STATE_LINE = /\[\[\s*настроени[ея]\s*([+-]?\d+)\s*,\s*отношени[ея]\s*([+-]?\d+)\s*\]\]/i;
// Факты о собеседнике она отдаёт такими же служебными строками. Отдельный запрос
// к модели на извлечение удвоил бы число обращений, а лимит аккаунта мы уже ловили.
const MEMO_LINE = /\[\[\s*запомнить\s*:\s*([^\]]{4,300})\]\]/gi;

// Служебная строка идёт последней в ответе. Вырезаем её вместе с любыми
// огрызками квадратных скобок, чтобы в переписку ничего не просочилось.
function parseState(reply) {
  const m = reply.match(STATE_LINE);

  const facts = [];
  for (const memo of reply.matchAll(MEMO_LINE)) {
    // Формат «вид | текст»; вид можно не указывать, тогда это факт.
    const parts = memo[1].split('|').map((s) => s.trim().replace(/\s+/g, ' '));
    const kinds = ['факт', 'предпочтение', 'событие', 'договорённость'];
    const kind = parts.length > 1 && kinds.includes(parts[0].toLowerCase())
      ? parts[0].toLowerCase()
      : 'факт';
    const text = (parts.length > 1 && kinds.includes(parts[0].toLowerCase())
      ? parts.slice(1).join(' ')
      : parts.join(' ')
    ).trim();
    if (text.length >= 4) facts.push({ kind, text });
  }

  const clean = reply
    .replace(MEMO_LINE, '')
    .replace(STATE_LINE, '')
    .replace(/\[\[[^\]]*\]?\]?\s*$/, '')
    .trim();

  if (!m) return { clean, dMood: 0, dTrust: 0, reported: false, facts };

  const cap = (n) => Math.max(-MAX_STEP, Math.min(MAX_STEP, Number(n) || 0));
  return { clean, dMood: cap(m[1]), dTrust: cap(m[2]), reported: true, facts };
}

// Терпение: падает от низкоусильного и назойливого, восстанавливается от
// содержательного. Возвращает дельту.
function patienceDelta(userText, history) {
  const text = userText.trim();
  const lower = text.toLowerCase();
  let d = 0;

  if (text.length <= 4) d -= 8; // «ок», «да», «угу»
  else if (text.length > 60) d += 5; // человек реально что-то рассказал

  const questions = (text.match(/\?/g) || []).length;
  if (questions >= 3) d -= 10;

  // Повтор: тот же вопрос, что он уже задавал.
  const asked = history.filter((m) => m.role === 'user').slice(-8, -1);
  if (asked.some((m) => m.content.trim().toLowerCase() === lower)) d -= 15;

  // Давление после отказа: два запроса подряд на личное или на фото.
  const pushy = /фото|фотк|селфи|созвон|позвон|голосов|встрет|номер|телеграм|откуда|город|настоящее имя/i;
  const prevUser = asked[asked.length - 1];
  if (pushy.test(lower) && prevUser && pushy.test(prevUser.content)) d -= 20;

  if (/ахах|ржу|кек|смешн|ору\b/i.test(lower)) d += 6; // ей зашло
  if (/сама|сам напиши|ты дура|тупая|заткнись/i.test(lower)) d -= 12;

  return d;
}

let routineCache = null;

function loadRoutine() {
  if (routineCache) return routineCache;
  try {
    routineCache = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'knowledge', 'persona', 'routine.json'), 'utf8')
    );
  } catch {
    routineCache = {};
  }
  return routineCache;
}

// Чем она занята. Выбор привязан к дате и часу, а не к случайности: иначе
// занятие меняется на каждой реплике и она выглядит несвязной.
function busyNow(now = new Date()) {
  const hour = now.getHours();
  const routine = loadRoutine();

  for (const [name, part] of Object.entries(routine)) {
    if (!part || !Array.isArray(part['часы']) || !part['часы'].includes(hour)) continue;
    const list = part['чем занята'] || [];
    if (!list.length) return '';
    const seed = now.getDate() * 24 + hour;
    return `${name}: ${list[seed % list.length]}`;
  }
  return '';
}

// Сколько его не было. Без этого она не может сказать «ты три дня не писал» —
// а именно такие мелочи и создают ощущение, что на той стороне кто-то живёт.
function gapPhrase(msSinceLast) {
  if (!msSinceLast || msSinceLast < 6 * 60 * 1000) return '';

  const min = Math.round(msSinceLast / 60000);
  if (min < 60) return `Он молчал ${min} минут.`;

  const hours = Math.round(min / 60);
  if (hours < 24) return `Он не писал ${hours} ${hours === 1 ? 'час' : 'часов'}.`;

  const days = Math.round(hours / 24);
  return `Он не писал ${days} ${days === 1 ? 'день' : days < 5 ? 'дня' : 'дней'}. Это долго, и ты это заметила.`;
}

// Слова, которые ничего не говорят о содержании: в счёт повторов не идут.
const COMMON = new Set([
  'просто', 'вообще', 'потому', 'который', 'которая', 'ничего', 'нормально',
  'сейчас', 'опять', 'больше', 'меньше', 'может', 'знаешь', 'думаю', 'думала',
  'сказал', 'сказала', 'хочешь', 'хотела', 'будешь', 'такое', 'такой', 'этого',
  'тебя', 'меня', 'себя', 'здесь', 'когда', 'зачем', 'почему', 'всякое',
]);

// Модель цепляется за одну удачную деталь и вставляет её в каждый ответ: в одном
// прогоне лапша всплыла в пяти ответах из восьми. Это такой же тик, как повтор
// зачина, только вычистить его нельзя — он вплетён в фразу. Поэтому собираем
// заезженные детали и просим в промпте их не трогать.
function staleDetails(history, lookback = 6) {
  const hers = history.filter((m) => m.role === 'assistant').slice(-lookback);
  if (hers.length < 2) return [];

  const seenIn = new Map();
  for (const m of hers) {
    const words = new Set(
      (m.content.toLowerCase().match(/[а-яё]{5,}/g) || []).filter((w) => !COMMON.has(w))
    );
    for (const w of words) seenIn.set(w, (seenIn.get(w) || 0) + 1);
  }

  return [...seenIn.entries()]
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([w]) => w);
}

// Имя — самый ценный факт и самый обидный, если потерялся. Модель его в
// служебную строку кладёт не всегда, поэтому представление ловим ещё и вручную.
const NAME_RE =
  /(?:меня\s+зовут|меня\s+звать|зови\s+меня|я\s*[—–-]\s*)\s*([а-яёa-z]{2,20})|меня\s+([а-яёa-z]{2,20})\s+звать/i;
// Вопрос об имени содержит те же слова, что и представление: «как меня звать
// помнишь?» иначе записывается как имя «Помнишь».
const NAME_QUESTION = /\?|\b(?:помнишь|забыл|знаешь|скажи|какое|как)\b/i;
const NOT_NAMES = new Set([
  'просто', 'тоже', 'такой', 'здесь', 'сейчас', 'вообще', 'помнишь', 'звать',
  'зовут', 'кто', 'как', 'что', 'забыл', 'знаешь', 'скажи', 'меня', 'тебя', 'бы', 'не',
]);

function hardFacts(text) {
  const out = [];
  const m = NAME_QUESTION.test(text) ? null : text.match(NAME_RE);
  const name = m && (m[1] || m[2]);
  if (name && !NOT_NAMES.has(name.toLowerCase())) {
    out.push({ kind: 'факт', text: `его зовут ${name[0].toUpperCase()}${name.slice(1).toLowerCase()}`, weight: 5 });
  }

  const age = text.match(/мне\s+(\d{2})\s*(?:лет|года|год)/i);
  if (age && Number(age[1]) >= 14 && Number(age[1]) <= 99) {
    out.push({ kind: 'факт', text: `ему ${age[1]}`, weight: 5 });
  }

  return out;
}

module.exports = {
  parseState,
  patienceDelta,
  busyNow,
  gapPhrase,
  staleDetails,
  hardFacts,
  MAX_STEP,
};

