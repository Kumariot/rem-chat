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

function personFile(id) {
  return path.join(PEOPLE_DIR, `${safeId(id)}.json`);
}

function loadPerson(id, name = '') {
  const p = readJson(personFile(id), {});
  const person = {
    id: String(id),
    // Имя из транспорта: как он подписан в телеграме. Не факт, что настоящее.
    name: name || p.name || '',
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
};


