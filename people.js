// people.js — по одному собеседнику на файл.
//
// До этого этапа переписка была одна, и всё лежало в data/history.json и
// data/state.json. Теперь у каждого своя история, своё отношение, своё терпение и
// своя веб-сессия DeepSeek, а общим остаётся только то, что принадлежит ей самой:
// настроение, модель и выбор, можно ли писать первой.
//
// Настроение общее намеренно: один человек испортил ей вечер — следующий получает
// её злой. Так живёт живой человек, и это дешевле, чем кажется.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { DATA_DIR } = require('./paths');
const PEOPLE_DIR = path.join(DATA_DIR, 'people');
const GLOBAL_FILE = path.join(DATA_DIR, 'state.json');

const MODEL = process.env.REM_MODEL || 'deepseek-ai/DeepSeek-V4.1-Flash-1017';

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
}

const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

// Идентификатор из транспорта может быть любым; в имя файла пускаем только
// безопасное, остальное заменяем.
const safeId = (id) => String(id).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'unknown';

// Общее состояние: то, что принадлежит ей, а не разговору.
function loadGlobal() {
  const s = readJson(GLOBAL_FILE, {});
  return {
    mood: clamp(num(s.mood, 0), -100, 100),
    model: s.model || MODEL,
    proactive: s.proactive !== false,
  };
}

function saveGlobal(g) {
  writeJson(GLOBAL_FILE, g);
  return g;
}

// Алиасы: username (латиницей в TG) → как звать по-человечески. Хранится в
// data/aliases.json; если файла нет — используем встроенные. Сопоставление по
// username, а если его нет — по отображаемому имени.
const ALIASES_FILE = path.join(DATA_DIR, 'aliases.json');
const DEFAULT_ALIASES = {
  wrath02: 'Андрей',
  nova_byte_ilya: 'Илья',
  namekakdela: 'Лёха',
  smaill22: 'Саня',
  maxsrc: 'Максим',
  mmmmmmh17: 'Муха',
};
function loadAliases() {
  const a = readJson(ALIASES_FILE, null);
  return a && typeof a === 'object' ? a : {};
}
function saveAliases(a) {
  writeJson(ALIASES_FILE, a);
  return a;
}
function aliasFor(username) {
  const u = String(username || '').trim().toLowerCase();
  if (!u) return '';
  const custom = loadAliases();
  return custom[u] || DEFAULT_ALIASES[u] || '';
}

// Режим токсика: набор чатов (ключ «chat» — '0' для лички или id группы), где он
// включён. Хранится отдельным файлом, чтобы не смешивался с основным состоянием.
const TOXIC_FILE = path.join(DATA_DIR, 'toxic.json');
function loadToxic() {
  const t = readJson(TOXIC_FILE, {});
  const on = t && typeof t.on === 'object' && t.on ? t.on : {};
  return { on };
}
function isToxic(chat) {
  return Boolean(loadToxic().on[String(chat)]);
}
function setToxic(chat, value) {
  const t = loadToxic();
  if (value) t.on[String(chat)] = true;
  else delete t.on[String(chat)];
  writeJson(TOXIC_FILE, t);
  return Boolean(value);
}

function personFile(id) {
  return path.join(PEOPLE_DIR, `${safeId(id)}.json`);
}

// Лента группового чата, общая для всех его участников: кто что сказал. Нужна,
// чтобы «болтовня по истории» опиралась на реальную беседу, а не на её реплики.
const GROUPS_DIR = path.join(DATA_DIR, 'groups');

function groupFile(chatId) {
  return path.join(GROUPS_DIR, `${safeId(chatId)}.json`);
}

function loadGroup(chatId) {
  const g = readJson(groupFile(chatId), {});
  return {
    chat: String(chatId),
    history: Array.isArray(g.history) ? g.history : [],
    lastActive: num(g.lastActive, 0),
    nextIdleChat: num(g.nextIdleChat, 0),
    lastDailyAt: num(g.lastDailyAt, 0),
    // Профили участников: { "<senderId>": { name, facts: [{text, ts}] } }.
    profiles: g.profiles && typeof g.profiles === 'object' ? g.profiles : {},
    // Внутренние шутки/мемы компании: [{ text, hits, ts }].
    memes: Array.isArray(g.memes) ? g.memes : [],
  };
}

function saveGroup(group) {
  writeJson(groupFile(group.chat), group);
  return group;
}

// Добавляет реплику в ленту группы и обрезает её, чтобы файл не пух бесконечно.
function appendGroup({ chat, name, text, ts = Date.now(), limit = 120 }) {
  const group = loadGroup(chat);
  const clean = String(text || '').trim().slice(0, 500);
  if (!clean) return group;
  group.history.push({ role: 'user', name: name || '', content: clean, ts });
  if (group.history.length > limit) group.history = group.history.slice(-limit);
  group.lastActive = ts;
  return saveGroup(group);
}

// Учёт её собственной реплики в группе (чтобы история была честной).
function appendGroupAssistant({ chat, text, ts = Date.now(), limit = 120 }) {
  const group = loadGroup(chat);
  const clean = String(text || '').trim().slice(0, 500);
  if (!clean) return group;
  group.history.push({ role: 'assistant', name: '', content: clean, ts });
  if (group.history.length > limit) group.history = group.history.slice(-limit);
  return saveGroup(group);
}

// Пол по имени — грубая, но рабочая прикидка для русских имён. 'f' — женский,
// 'm' — мужской, '' — не понять. Нужна, чтобы она говорила «она/он» правильно.
const FEMALE_NAMES = new Set(
  ('аня анна анастасия мария маша даша дарья екатерина катя катерина юля юлия оля ольга ' +
    'наташа наталья света светлана вера надежда любовь таня татьяна ира ирина лена елена ' +
    'саша саша полина поля кристина крис вика виктория софия соня софа алиса алина алла ' +
    'ксюша ксения оксана регина диана лиза елизавета валерия лера милана карина инна ' +
    'жанна злата ульяна василиса агния милена алёна алена таисия станислава влада ' +
    'евгения женя роза майя ева лилия лиля нина тамара зоя ангелина валерия').split(/\s+/)
);
const MALE_NAMES = new Set(
  ('саша александр миша михаил гоша георгий вася василий серёжа сергей дима дмитрий ' +
    'алексей лёша лёха леха иван ваня влад владислав максим макс кирилл никита паша ' +
    'павел саша санек артем артём артемий егор юра юрий андрей рома роман коля николай ' +
    'игорь олег денис данил даниил арсений тимофей стёпа степан матвей марк гриша григорий ' +
    'батя валера валерий евгений стас станислав борис глеб фёдор федор савва толя анатолий ' +
    'вова владимир юлиан wicked wrath name космо').split(/\s+/)
);
function guessGender(name) {
  const first = String(name || '').trim().toLowerCase().split(/\s+/)[0].replace(/[^а-яёa-z]/gi, '');
  if (!first) return '';
  if (FEMALE_NAMES.has(first)) return 'f';
  if (MALE_NAMES.has(first)) return 'm';
  // По окончанию — только запасной, самый приблизительный вариант.
  if (/(а|я)$/.test(first)) return 'f';
  if (/[йнрвмдсгктлбчжшщфцзхп]$/.test(first)) return 'm';
  return '';
}
const GENDER_RU = { f: 'женщина', m: 'мужчина' };

// Профиль участника группы: кто он, чем занимается, ник в РП, с кем в ссоре.
// Хранится отдельно от памяти лички: в группе у неё своё знание о людях.
function memberProfile({ chat, senderId, name = '', fact }) {
  const group = loadGroup(chat);
  const key = String(senderId || name || '').trim();
  if (!key) return null;
  if (!group.profiles[key]) group.profiles[key] = { name: name || key, facts: [] };
  const prof = group.profiles[key];
  if (name) prof.name = name;
  const clean = String(fact || '').trim().replace(/\s+/g, ' ').slice(0, 240);
  if (clean) {
    // Такой же факт не дублируем, но освежаем дату.
    const same = prof.facts.find((f) => f.text.toLowerCase() === clean.toLowerCase());
    if (same) same.ts = Date.now();
    else prof.facts.push({ text: clean, ts: Date.now() });
    // Держим не больше 25 фактов на человека — самое свежее оставляем.
    if (prof.facts.length > 25) prof.facts = prof.facts.slice(-25);
  }
  saveGroup(group);
  return prof;
}

// Внутренние шутки компании: один и тот же мем копится счётчиком, свежие сверху.
function addMeme({ chat, text }) {
  const group = loadGroup(chat);
  const clean = String(text || '').trim().replace(/\s+/g, ' ').slice(0, 200);
  if (clean.length < 4) return null;
  const same = group.memes.find((m) => m.text.toLowerCase() === clean.toLowerCase());
  if (same) {
    same.hits = (same.hits || 1) + 1;
    same.ts = Date.now();
  } else {
    group.memes.push({ text: clean, hits: 1, ts: Date.now() });
    if (group.memes.length > 40) group.memes = group.memes.slice(-40);
  }
  saveGroup(group);
  return clean;
}

function loadPerson(id, name = '') {
  const p = readJson(personFile(id), {});
  const person = {
    id: String(id),
    // Имя из транспорта: как он подписан в телеграме. Не факт, что настоящее.
    name: name || p.name || '',
    // Пол: 'f'/'m'/'' — чтобы обращаться «она/он» правильно. Если явно не задан,
    // прикидываем по имени (и запоминаем, чтобы не пересчитывать каждый раз).
    gender: p.gender || guessGender(name || p.name || ''),
    history: Array.isArray(p.history) ? p.history : [],
    trust: clamp(num(p.trust, 10), -100, 100),
    patience: clamp(num(p.patience, 100), 0, 100),
    // Своя веб-сессия DeepSeek на каждого: иначе разговоры смешаются в один чат.
    sessionId: p.sessionId || `rem-${safeId(id)}-${crypto.randomUUID().slice(0, 8)}`,
    lastSeen: num(p.lastSeen, 0),
    nextPingAfter: num(p.nextPingAfter, 0),
    // Когда в следующий раз можно самой чиркнуть «от нечего делать».
    nextIdleChat: num(p.nextIdleChat, 0),
    pingsSinceHim: num(p.pingsSinceHim, 0),
    sessionTurns: num(p.sessionTurns, 0),
    needBrief: Boolean(p.needBrief),
    sticky: p.sticky && typeof p.sticky === 'object' ? p.sticky : {},
    // Истории по чатам. В личке — одна на собеседника (ключ '0'); в группе у
    // каждого чата своя, чтобы разговоры из разных бесед не путались. Формат:
    // { "<chatId>": [{role, content, ts}], ... }. Поле history выше остаётся
    // «основной» лентой — из лички или из первого чата, где её слышали.
    chats: p.chats && typeof p.chats === 'object' ? p.chats : {},
    // Писала ли ему когда-нибудь: первой в незнакомые чаты она не лезет.
    everWrote: Boolean(p.everWrote),
  };
  return person;
}

function savePerson(person) {
  writeJson(personFile(person.id), person);
  return person;
}

function list() {
  try {
    return fs
      .readdirSync(PEOPLE_DIR)
      .filter((f) => f.endsWith('.json'))
      .map((f) => readJson(path.join(PEOPLE_DIR, f), null))
      .filter(Boolean)
      .map((p) => ({
        id: p.id,
        name: p.name || '',
        messages: (p.history || []).length,
        trust: p.trust,
        lastSeen: p.lastSeen || 0,
      }))
      .sort((a, b) => b.lastSeen - a.lastSeen);
  } catch {
    return [];
  }
}

// Перенос старой одиночной переписки в собеседника «local» — того, что идёт из
// веб-интерфейса. Старые файлы не удаляем: пусть лежат как страховка.
function migrateLegacy() {
  if (fs.existsSync(PEOPLE_DIR) && fs.readdirSync(PEOPLE_DIR).length) return null;

  const history = readJson(path.join(DATA_DIR, 'history.json'), null);
  if (!Array.isArray(history) || !history.length) return null;

  const old = readJson(GLOBAL_FILE, {});
  const person = loadPerson('local', 'веб-чат');
  person.history = history;
  person.trust = clamp(num(old.trust, 10), -100, 100);
  person.patience = clamp(num(old.patience, 100), 0, 100);
  if (old.sessionId) person.sessionId = old.sessionId;
  person.lastSeen = num(old.lastSeen, 0);
  person.sessionTurns = num(old.sessionTurns, 0);
  person.sticky = old.sticky && typeof old.sticky === 'object' ? old.sticky : {};
  savePerson(person);

  console.log(`Перенесена старая переписка в собеседника «local»: ${history.length} сообщений.`);
  return person;
}

module.exports = {
  loadGlobal,
  saveGlobal,
  load: loadPerson,
  save: savePerson,
  list,
  migrateLegacy,
  safeId,
  clamp,
  num,
  loadGroup,
  saveGroup,
  appendGroup,
  appendGroupAssistant,
  memberProfile,
  addMeme,
  guessGender,
  GENDER_RU,
  isToxic,
  setToxic,
  aliasFor,
  loadAliases,
  saveAliases,
};


