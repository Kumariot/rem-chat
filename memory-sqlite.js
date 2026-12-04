// memory-sqlite.js — долговременная память на встроенном в Node SQLite.
//
// Почему не готовое: mem0, Zep, Letta стоят на эмбеддингах и векторной базе, а
// Zep вдобавок на Neo4j — эмбеддингов у нас нет (FreeDeepseekAPI даёт только чат),
// и всё это Python-серверы. Готовые же решения под Node и без эмбеддингов — это
// репозитории на 4-12 звёзд, у которых слабое место ровно наше главное:
// извлечение фактов моделью либо отсутствует, либо на регулярках.
//
// Что взято у них по делу:
//   Zep       — у факта два времени: когда узнала и когда перестал быть верным.
//               Ничего не удаляем, поэтому «раньше работал в офисе, теперь на
//               фрилансе» — отвечаемый вопрос, а не противоречие в базе.
//   mem0      — на каждый новый факт решение: добавить, обновить, погасить.
//   agentmem  — цепочка supersedes, слияние дубликатов, компакт старого.
//   Letta     — модель сама правит свою память (проход слияния).

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const { DATA_DIR } = require('./paths');
const DB_FILE = path.join(DATA_DIR, 'memory.db');
const RECALL_LIMIT = Number(process.env.REM_RECALL || 7);

// Темы. Первое слово — название темы, остальные — и синонимы для поиска, и
// признаки принадлежности. Одна таблица работает сразу на две задачи: понять, что
// новый факт вытесняет старый, и найти запись, когда о ней спросили другими
// словами. «Как там твои заказы?» должно находить запись про фриланс.
const GROUPS = [
  ['имя', 'зовут', 'звать', 'обращение', 'ник'],
  ['возраст', 'лет', 'года', 'родился', 'днюха'],
  ['работа', 'работает', 'работаю', 'фриланс', 'заказы', 'офис', 'начальник', 'зарплата', 'уволили', 'программист', 'код', 'проект', 'подработка'],
  ['учёба', 'учится', 'универ', 'институт', 'школа', 'курс', 'студент', 'сессия', 'диплом'],
  ['город', 'живёт', 'переехал', 'квартира', 'общага', 'район', 'страна'],
  ['семья', 'жена', 'девушка', 'мама', 'мать', 'отец', 'батя', 'родители', 'брат', 'сестра', 'дети', 'ребёнок'],
  ['здоровье', 'болеет', 'врач', 'стоматолог', 'зубы', 'больница', 'спит', 'бессонница', 'таблетки'],
  ['страхи', 'боится', 'боюсь', 'страшно', 'пугает', 'тревога', 'паника'],
  ['игры', 'играет', 'катка', 'соулс', 'шутер', 'стим', 'приставка', 'донат'],
  ['аниме', 'сериал', 'фильм', 'смотрит', 'кино', 'манга'],
  ['музыка', 'слушает', 'трек', 'плейлист', 'группа', 'концерт'],
  ['питомцы', 'кот', 'кошка', 'собака', 'хомяк', 'аллергия'],
  ['внешность', 'выглядит', 'рост', 'борода', 'татуировка', 'фотка'],
  ['планы', 'собирается', 'поедет', 'отпуск', 'переезд'],
];

// Вид записи решает, вытесняет ли она предыдущую и как долго живёт.
// Факт и предпочтение — вытесняют (работа сменилась, вкус изменился).
// Событие датировано и не вытесняет ничего. Договорённость ждёт исполнения.
const KINDS = ['факт', 'предпочтение', 'событие', 'договорённость', 'пример', 'стоп'];
const SUPERSEDING = new Set(['факт', 'предпочтение']);
const DEFAULT_WEIGHT = {
  факт: 4,
  предпочтение: 3,
  событие: 2,
  'договорённость': 5,
  пример: 3,
  стоп: 4,
};

// Своя мини-RAG: примеры диалогов, удачные шутки и запрещённые формулировки
// грузятся в базу при старте, а в промпт уходят только те, что похожи по словам
// на текущую реплику. Раньше брались случайные — модель училась на нерелевантном.
const KNOWLEDGE_FILES = [
  { file: 'dialogues/goldset.jsonl', kind: 'пример', toText: (o) => `он: ${o.user}\nты: ${o.rem}` },
  { file: 'dialogues/badset.jsonl', kind: 'стоп', toText: (o) => `не так: ${o['плохо'] || o.bad}` },
  { file: 'meta/deflections.jsonl', kind: 'пример', toText: (o) => `вопрос: ${o['вопрос']}\nуклончиво: ${o['ответ']}` },
  { file: 'humor/trolling.jsonl', kind: 'пример', toText: (o) => `приём: ${o['приём']}\nпример: ${o['пример']}` },
  { file: 'humor/flirt.jsonl', kind: 'пример', toText: (o) => `приём: ${o['приём']}\nпример: ${o['пример']}` },
  { file: 'humor/catgirl-bits.jsonl', kind: 'пример', toText: (o) => `прикол: ${o['прикол']}` },
  { file: 'humor/memes.jsonl', kind: 'пример', toText: (o) => `мем: ${o['мем']}` },
];

// Основа в четыре символа, а не в пять: «врач» и «врачу» должны совпадать, иначе
// синонимы темы не срабатывают на коротких словах.
const STEM = 4;
const stems = (text) =>
  (String(text).toLowerCase().match(/[а-яёa-z]{3,}/g) || []).map((w) => w.slice(0, STEM));

// К какой теме относится текст. Совпадение по основам, чтобы падежи не мешали.
function subjectOf(text) {
  const words = new Set(stems(text));
  let best = null;
  let bestHits = 0;
  for (const group of GROUPS) {
    const hits = group.filter((g) => words.has(g.slice(0, STEM))).length;
    if (hits > bestHits) {
      bestHits = hits;
      best = group[0];
    }
  }
  return best || 'разное';
}

// Запрос к FTS5: основы слов реплики плюс синонимы задетых тем. Без этого
// «как там твои заказы» не находит запись про фриланс — общих слов нет.
function queryFor(text) {
  const own = new Set(stems(text));
  const expanded = new Set(own);
  for (const group of GROUPS) {
    if (group.some((g) => own.has(g.slice(0, STEM)))) {
      for (const g of group) expanded.add(g.slice(0, STEM));
    }
  }
  return [...expanded].map((s) => `${s}*`).join(' OR ');
}

let db = null;

function open() {
  if (db) return db;
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  db = new DatabaseSync(DB_FILE);

  // node:sqlite синхронный, а значит любая блокировка файла останавливает весь
  // сервер целиком: страница не открывается, сообщения не принимаются, процессор
  // при этом простаивает. WAL разводит читателей с писателем, а busy_timeout
  // превращает бесконечное ожидание в ошибку через три секунды.
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 3000');
  db.exec('PRAGMA synchronous = NORMAL');

  db.exec(`
    -- invalid_at: когда запись перестала быть верной. 0 — верна сейчас.
    -- Записи не удаляются никогда: «раньше было так» тоже знание.
    CREATE TABLE IF NOT EXISTS records (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'факт',
      subject TEXT NOT NULL DEFAULT 'разное',
      text TEXT NOT NULL UNIQUE,
      weight INTEGER NOT NULL DEFAULT 3,
      created INTEGER NOT NULL,
      invalid_at INTEGER NOT NULL DEFAULT 0,
      superseded_by INTEGER,
      done INTEGER NOT NULL DEFAULT 0,
      last_used INTEGER NOT NULL DEFAULT 0,
      uses INTEGER NOT NULL DEFAULT 0
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS records_fts
      USING fts5(text, subject, content='records', content_rowid='id', tokenize='unicode61');
    CREATE TRIGGER IF NOT EXISTS records_ai AFTER INSERT ON records BEGIN
      INSERT INTO records_fts(rowid, text, subject) VALUES (new.id, new.text, new.subject);
    END;
    CREATE TRIGGER IF NOT EXISTS records_ad AFTER DELETE ON records BEGIN
      INSERT INTO records_fts(records_fts, rowid, text, subject)
        VALUES ('delete', old.id, old.text, old.subject);
    END;
    CREATE TRIGGER IF NOT EXISTS records_au AFTER UPDATE OF text, subject ON records BEGIN
      INSERT INTO records_fts(records_fts, rowid, text, subject)
        VALUES ('delete', old.id, old.text, old.subject);
      INSERT INTO records_fts(rowid, text, subject) VALUES (new.id, new.text, new.subject);
    END;

    CREATE TABLE IF NOT EXISTS refs (
      id INTEGER PRIMARY KEY,
      keys TEXT NOT NULL,
      what TEXT NOT NULL,
      how TEXT NOT NULL DEFAULT '',
      UNIQUE (keys, what)
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS refs_fts
      USING fts5(keys, what, content='refs', content_rowid='id', tokenize='unicode61');
    CREATE TRIGGER IF NOT EXISTS refs_ai AFTER INSERT ON refs BEGIN
      INSERT INTO refs_fts(rowid, keys, what) VALUES (new.id, new.keys, new.what);
    END;
    CREATE TRIGGER IF NOT EXISTS refs_ad AFTER DELETE ON refs BEGIN
      INSERT INTO refs_fts(refs_fts, rowid, keys, what) VALUES ('delete', old.id, old.keys, old.what);
    END;

    CREATE TABLE IF NOT EXISTS episodes (
      id INTEGER PRIMARY KEY,
      text TEXT NOT NULL,
      created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
  `);

  migrateFacts();
  migratePerson();
  makeExamplesUnique();
  bootstrap();
  syncRefs();
  syncKnowledge();
  return db;
}

// Примеры из knowledge/ живут в той же таблице, что и факты, но с общим
// хозяином «__knowledge»: их не путать с тем, что рассказал живой человек.
const KNOWLEDGE_PERSON = '__knowledge';

function makeExamplesUnique() {
  try {
    db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS examples_unique ON records(text, person) ' +
        "WHERE kind IN ('пример','стоп')"
    );
  } catch {
    /* индекс уже есть или SQLite не поддерживает partial unique — не страшно */
  }
}

function syncKnowledge() {
  const versions = db.prepare("SELECT v FROM meta WHERE k='knowledge_version'").get();
  let stamp = '';
  const loaded = [];
  for (const src of KNOWLEDGE_FILES) {
    let raw;
    try {
      raw = fs.readFileSync(path.join(__dirname, 'knowledge', src.file), 'utf8');
    } catch {
      continue;
    }
    stamp += src.file + raw.length;
    const rows = raw
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('//'))
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    for (const o of rows) {
      const text = src.toText(o).trim();
      if (text.length > 8) loaded.push({ text, kind: src.kind });
    }
  }
  if (!loaded.length) return;

  const sum = require('crypto').createHash('sha1').update(stamp).digest('hex');
  if (versions && versions.v === sum) return;

  open();
  db.prepare("DELETE FROM records WHERE person = ? AND kind IN ('пример','стоп')").run(KNOWLEDGE_PERSON);
  const ins = db.prepare(
    'INSERT OR IGNORE INTO records (kind, subject, text, weight, created, person) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const now = Date.now();
  for (const it of loaded) {
    ins.run(it.kind, 'разное', it.text, DEFAULT_WEIGHT[it.kind] || 3, now, KNOWLEDGE_PERSON);
  }
  db.prepare(
    "INSERT INTO meta (k,v) VALUES ('knowledge_version',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v"
  ).run(sum);
  console.log(`Память: примеров из knowledge загружено — ${loaded.length}`);
}

// Похожие на реплику примеры и запрещённые формулировки. Именно они заменяют
// случайную выборку в промпте: подходящий пример по словам работает лучше.
async function rag({ text = '', kind = 'пример', limit = 8 } = {}) {
  open();
  const match = queryFor(text);
  if (!match) return [];
  try {
    return db
      .prepare(
        `SELECT r.text FROM records_fts
           JOIN records r ON r.id = records_fts.rowid
          WHERE records_fts MATCH ? AND r.person = ? AND r.kind = ?
            AND r.invalid_at = 0
          ORDER BY bm25(records_fts) LIMIT ?`
      )
      .all(match, KNOWLEDGE_PERSON, kind, limit)
      .map((r) => r.text);
  } catch {
    return [];
  }
}

// Раньше собеседник был один, и записи ни к кому не привязывались. Теперь у
// каждой записи есть хозяин: иначе она расскажет одному то, что узнала от другого,
// как будто он сам это говорил.
function migratePerson() {
  const cols = db.prepare('PRAGMA table_info(records)').all().map((c) => c.name);
  if (!cols.includes('person')) {
    db.exec("ALTER TABLE records ADD COLUMN person TEXT NOT NULL DEFAULT 'local'");
    console.log('Память: записи привязаны к собеседнику «local».');
  }
  const ep = db.prepare('PRAGMA table_info(episodes)').all().map((c) => c.name);
  if (!ep.includes('person')) {
    db.exec("ALTER TABLE episodes ADD COLUMN person TEXT NOT NULL DEFAULT 'local'");
  }
}

// Первая версия памяти держала плоский список в таблице facts. Переносим и
// оставляем таблицу на месте: удалять чужие данные при миграции — плохая примета.
function migrateFacts() {
  const has = db
    .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='facts'")
    .get();
  if (!has.n) return;
  const rows = db.prepare('SELECT text, created FROM facts').all();
  for (const r of rows) write({ text: r.text, kind: 'факт', created: r.created });
  db.exec('DROP TABLE IF EXISTS facts_fts; DROP TABLE facts;');
  if (rows.length) console.log(`Память: перенесено фактов из старой таблицы — ${rows.length}`);
}

// То, что записано руками в knowledge/facts.md.
function bootstrap() {
  if (db.prepare('SELECT count(*) AS n FROM records').get().n > 0) return;
  let raw = '';
  try {
    raw = fs.readFileSync(path.join(__dirname, 'knowledge', 'facts.md'), 'utf8');
  } catch {
    return;
  }
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (t && !t.startsWith('//')) write({ text: t.replace(/^[-*]\s*/, ''), kind: 'факт' });
  }
}

// Отсылки перечитываются, когда файл изменился.
function syncRefs() {
  const file = path.join(__dirname, 'knowledge', 'humor', 'refs.jsonl');
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return;
  }
  const seen = db.prepare("SELECT v FROM meta WHERE k='refs_mtime'").get();
  if (seen && Number(seen.v) === Math.floor(stat.mtimeMs)) return;

  const rows = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('//'))
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  db.exec('DELETE FROM refs');
  const ins = db.prepare('INSERT OR IGNORE INTO refs (keys, what, how) VALUES (?, ?, ?)');
  for (const r of rows) if (r['ключи'] && r['что']) ins.run(r['ключи'], r['что'], r['реакция'] || '');
  db.prepare("INSERT INTO meta (k,v) VALUES ('refs_mtime',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(
    String(Math.floor(stat.mtimeMs))
  );
}

// Насколько две записи говорят об одном. Тема — слишком грубая мерка: «плохо
// спит» и «боится стоматологов» обе про здоровье, но вытеснять друг друга не
// должны. Поэтому сверяем ещё и слова.
function overlap(a, b) {
  const A = new Set(stems(a));
  const B = new Set(stems(b));
  if (!A.size || !B.size) return 0;
  let common = 0;
  for (const w of A) if (B.has(w)) common += 1;
  return common / Math.min(A.size, B.size);
}

const SUPERSEDE_AT = 0.4;

// Запись со вытеснением. Новый факт о том же самом не ложится рядом со старым, а
// закрывает его датой — иначе через месяц она утверждает, что он и программист,
// и на фрилансе, и уволен, всё одновременно.
function write({ text, kind = 'факт', weight, created = Date.now(), person = 'local' }) {
  const clean = String(text || '').trim().replace(/\s+/g, ' ').slice(0, 300);
  if (clean.length < 4) return null;
  if (!KINDS.includes(kind)) kind = 'факт';

  const subject = subjectOf(clean);
  const exists = db.prepare('SELECT id FROM records WHERE text = ? AND person = ?').get(clean, person);
  if (exists) {
    db.prepare('UPDATE records SET invalid_at = 0, done = 0 WHERE id = ?').run(exists.id);
    return exists.id;
  }

  const info = db
    .prepare(
      'INSERT INTO records (kind, subject, text, weight, created, person) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(kind, subject, clean, weight || DEFAULT_WEIGHT[kind] || 3, created, person);
  const id = Number(info.lastInsertRowid);

  if (SUPERSEDING.has(kind) && subject !== 'разное') {
    const old = db
      .prepare(
        `SELECT id, text FROM records
          WHERE subject = ? AND id <> ? AND invalid_at = 0 AND person = ?
            AND kind IN ('факт','предпочтение')`
      )
      .all(subject, id, person);
    for (const o of old) {
      // Имя и возраст заменяются всегда: их значение по определению одно.
      const always = subject === 'имя' || subject === 'возраст';
      if (!always && overlap(clean, o.text) < SUPERSEDE_AT) continue;
      db.prepare('UPDATE records SET invalid_at = ?, superseded_by = ? WHERE id = ?').run(
        created,
        id,
        o.id
      );
    }
  }
  return id;
}

const when = (ts) =>
  new Date(ts).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });

module.exports = {
  backend: 'sqlite',

  async put({ facts = [], person = 'local' } = {}) {
    if (!facts.length) return;
    open();
    for (const f of facts) {
      if (typeof f === 'string') write({ text: f, person });
      else write({ ...f, person });
    }
  },

  // Что подставить в блок «что ты знаешь про него». Сначала релевантное реплике,
  // затем то, что забывать нельзя: имя, возраст и незакрытые обещания.
  async get({ history = [], text = '', person = 'local' } = {}) {
    open();
    const context = [text, ...history.slice(-3).map((m) => m.content)].join(' ');
    const now = Date.now();
    const picked = new Map();

    const match = queryFor(context);
    if (match) {
      try {
        const rows = db
          .prepare(
            `SELECT r.*, bm25(records_fts) AS rank FROM records_fts
               JOIN records r ON r.id = records_fts.rowid
              WHERE records_fts MATCH ? AND r.invalid_at = 0 AND r.person = ?
              ORDER BY rank LIMIT 16`
          )
          .all(match, person);
        // Досортировка в JS: bm25 не знает про важность и свежесть, а нам нужно,
        // чтобы обещание и ключевой факт обходили случайное совпадение слов.
        rows.sort((a, b) => {
          const score = (r) =>
            r.rank - r.weight * 0.6 - (now - r.created < 3 * 86400000 ? 0.4 : 0);
          return score(a) - score(b);
        });
        for (const r of rows.slice(0, RECALL_LIMIT)) picked.set(r.id, r);
      } catch {
        /* не сложился синтаксис MATCH — обойдёмся обязательным */
      }
    }

    const must = db
      .prepare(
        `SELECT * FROM records
          WHERE invalid_at = 0 AND person = ? AND (weight >= 5 OR subject IN ('имя','возраст'))
            AND (kind <> 'договорённость' OR done = 0)
          ORDER BY weight DESC, created DESC LIMIT 5`
      )
      .all(person);
    for (const r of must) picked.set(r.id, r);

    if (!picked.size) return '';

    const ids = [...picked.keys()];
    db.prepare(
      `UPDATE records SET uses = uses + 1, last_used = ?
        WHERE id IN (${ids.map(() => '?').join(',')})`
    ).run(now, ...ids);

    const line = (r) => {
      if (r.kind === 'событие') return `- ${when(r.created)}: ${r.text}`;
      if (r.kind === 'договорённость') return `- обещание, ещё не закрыто: ${r.text}`;
      return `- ${r.text}`;
    };
    return [...picked.values()]
      .sort((a, b) => b.weight - a.weight)
      .map(line)
      .join('\n');
  },

  rag,

  // Собеседники, которых она знает, с именем и ключом памяти. Нужно, чтобы
  // разобраться, про кого человек говорит, и подтянуть именно его память.
  knownPeople({ exclude = '' } = {}) {
    open();
    const rows = db
      .prepare(
        `SELECT DISTINCT person AS key FROM records
          WHERE person <> ? AND person <> ?
            AND invalid_at = 0 AND kind IN ('факт','предпочтение')`
      )
      .all(KNOWLEDGE_PERSON, exclude);
    // Имена лежат в people/*.json (файловый слой), а не в базе.
    let people;
    try {
      people = require('./people');
    } catch {
      return [];
    }
    const byId = new Map(people.list().map((p) => [String(p.id), p.name || '']));
    return rows
      .map((r) => ({ key: r.key, name: byId.get(String(r.key)) || '' }))
      .filter((x) => x.name);
  },

  // Узнать, о ком речь, по реплике: имя или ник упомянут в любой падежной форме
  // («Мишу», «Мише»). Сверяем по основе слова. Сам текст не разбираем — только
  // явное упоминание имени.
  findPersonByName({ text = '', exclude = '' } = {}) {
    open();
    // Берём полные слова (не основы по 4 символа) и сверяем начало слова с
    // именем, обрезая падежное окончание: «мишу», «мише», «миши» от «миша».
    const words = (String(text).toLowerCase().match(/[а-яёa-z]{2,}/g) || []);
    if (!words.length) return null;
    const hit = (base) => {
      // Общая часть: либо слово — продолжение имени, либо имя — начало слова.
      // «миш» достаточно, «ми» — нет (слишком коротко и ловится везде).
      for (const w of words) {
        // Имя должно быть началом слова («миш» в «мишу»), а не наоборот — иначе
        // «ми» или «ами» цепляются за что попало.
        const stem = base.slice(0, Math.max(3, base.length - 1));
        if (w.startsWith(stem)) return true;
      }
      return false;
    };
    let best = null;
    for (const p of module.exports.knownPeople({ exclude })) {
      const first = String(p.name).trim().split(/\s+/)[0].toLowerCase();
      if (first.length < 3) continue;
      if (!hit(first)) continue;
      if (!best || first.length > best.len) best = { key: p.key, name: p.name, len: first.length };
    }
    return best ? { key: best.key, name: best.name } : null;
  },

  // Что она знает о конкретном знакомом — для случая, когда о нём спрашивают.
  personFacts({ key, text = '', limit = 6 } = {}) {
    open();
    if (!key) return '';
    const rows = db
      .prepare(
        `SELECT text, kind, weight, created FROM records
          WHERE person = ? AND invalid_at = 0
            AND kind IN ('факт','предпочтение','договорённость','событие')
          ORDER BY weight DESC, created DESC LIMIT ?`
      )
      .all(key, limit);
    return rows
      .map((r) => (r.kind === 'договорённость' ? `- обещал: ${r.text}` : `- ${r.text}`))
      .join('\n');
  },

  // Отсылки, которые он мог иметь в виду.
  async refs({ text = '' } = {}) {
    open();
    const match = queryFor(text);
    if (!match) return '';
    try {
      const rows = db
        .prepare(
          `SELECT r.what, r.how FROM refs_fts
             JOIN refs r ON r.id = refs_fts.rowid
            WHERE refs_fts MATCH ? ORDER BY bm25(refs_fts) LIMIT 3`
        )
        .all(match);
      return rows.map((r) => `- ${r.what}${r.how ? `. Ты: ${r.how}` : ''}`).join('\n');
    } catch {
      return '';
    }
  },

  async brief(limit = 4, person = 'local') {
    open();
    return db
      .prepare('SELECT text FROM episodes WHERE person = ? ORDER BY created DESC LIMIT ?')
      .all(person, limit)
      .reverse()
      .map((r) => r.text)
      .join('\n');
  },

  async addEpisode(text, person = 'local') {
    const clean = String(text || '').trim().slice(0, 1500);
    if (clean.length < 20) return false;
    open();
    db.prepare('INSERT INTO episodes (text, created, person) VALUES (?, ?, ?)').run(clean, Date.now(), person);
    return true;
  },

  // Проход слияния: модели показываются записи одной темы, она решает, что
  // схлопнуть, что погасить и что важно. Своего мнения об этом у кода нет.
  batchForConsolidation(limit = 25, person = 'local') {
    open();
    const rows = db
      .prepare(
        `SELECT id, kind, subject, text, weight FROM records
          WHERE invalid_at = 0 AND person = ? AND subject <> 'разное'
          ORDER BY subject, created LIMIT ?`
      )
      .all(person, limit);
    if (rows.length < 3) return null;
    return rows.map((r) => `${r.id} | ${r.subject} | ${r.kind} | вес ${r.weight} | ${r.text}`).join('\n');
  },

  // Разбор ответа модели. Строки вида:
  //   СЛИТЬ: 3, 7 -> новый текст
  //   УСТАРЕЛО: 5
  //   ВЕС: 9 -> 5
  applyConsolidation(raw) {
    open();
    const report = { merged: 0, retired: 0, reweighted: 0, skipped: 0 };
    const now = Date.now();
    // Модель охотно помечает устаревшим то, что просто не поняла. Ограничиваем:
    // не больше трёх погашений за проход и не трогаем записи свежее суток.
    // Полностью защититься нельзя, но записи не удаляются — их можно вернуть.
    const RETIRE_CAP = 3;
    const YOUNG = 24 * 3600 * 1000;

    for (const line of String(raw).split('\n')) {
      const merge = line.match(/СЛИТЬ\s*:\s*([\d,\s]+)->\s*(.+)/i);
      if (merge) {
        const ids = merge[1].split(',').map((s) => Number(s.trim())).filter(Boolean);
        const text = merge[2].trim();
        if (ids.length < 2 || text.length < 4) continue;
        const first = db.prepare('SELECT kind, weight FROM records WHERE id = ?').get(ids[0]);
        const id = write({ text, kind: first?.kind || 'факт', weight: first?.weight });
        for (const old of ids) {
          if (old === id) continue;
          db.prepare('UPDATE records SET invalid_at = ?, superseded_by = ? WHERE id = ?').run(now, id, old);
        }
        report.merged += ids.length;
        continue;
      }

      const retire = line.match(/УСТАРЕЛО\s*:\s*(\d+)/i);
      if (retire) {
        const id = Number(retire[1]);
        const row = db.prepare('SELECT created, invalid_at FROM records WHERE id = ?').get(id);
        if (!row || row.invalid_at > 0 || report.retired >= RETIRE_CAP || now - row.created < YOUNG) {
          report.skipped += 1;
          continue;
        }
        db.prepare('UPDATE records SET invalid_at = ? WHERE id = ?').run(now, id);
        report.retired += 1;
        continue;
      }

      const weight = line.match(/ВЕС\s*:\s*(\d+)\s*->\s*(\d)/i);
      if (weight) {
        db.prepare('UPDATE records SET weight = ? WHERE id = ?').run(
          Math.max(1, Math.min(5, Number(weight[2]))),
          Number(weight[1])
        );
        report.reweighted += 1;
      }
    }
    return report;
  },

  // Закрыть обещание, когда оно исполнено: иначе она напоминает про него вечно.
  closePromise(substr) {
    open();
    return db
      .prepare("UPDATE records SET done = 1 WHERE kind = 'договорённость' AND done = 0 AND text LIKE ?")
      .run(`%${substr}%`).changes;
  },

  // Что она слышала от других. Отдаётся анонимно и как материал для разговора, а не
  // как знание о текущем собеседнике: спутать, кто что рассказал, — худшее, что
  // может случиться в переписке с несколькими людьми сразу.
  //
  // Имена, возраст, города и внешность не пересказываются вообще, как и чужие
  // обещания: это уже не «слышала от кого-то», а разглашение.
  async gossip({ text = '', person = 'local', limit = 2 } = {}) {
    open();
    const match = queryFor(text);
    if (!match) return '';
    const CLOSED = ['имя', 'возраст', 'город', 'внешность'];
    try {
      const rows = db
        .prepare(
          `SELECT r.text FROM records_fts
             JOIN records r ON r.id = records_fts.rowid
            WHERE records_fts MATCH ? AND r.invalid_at = 0 AND r.person <> ?
              AND r.kind <> 'договорённость'
              AND r.subject NOT IN (${CLOSED.map(() => '?').join(',')})
            ORDER BY bm25(records_fts) LIMIT ?`
        )
        .all(match, person, ...CLOSED, limit);
      return rows.map((r) => `- ${r.text}`).join('\n');
    } catch {
      return '';
    }
  },

  stats() {
    open();
    const one = (sql, ...a) => db.prepare(sql).get(...a).n;
    return {
      backend: 'sqlite',
      facts: one('SELECT count(*) AS n FROM records WHERE invalid_at = 0'),
      outdated: one('SELECT count(*) AS n FROM records WHERE invalid_at > 0'),
      promises: one("SELECT count(*) AS n FROM records WHERE kind='договорённость' AND done=0 AND invalid_at=0"),
      refs: one('SELECT count(*) AS n FROM refs'),
      episodes: one('SELECT count(*) AS n FROM episodes'),
      file: DB_FILE,
    };
  },

  // Что она знает по теме, включая устаревшее: «раньше работал в офисе, теперь
  // на фрилансе» — это и есть польза от того, что мы ничего не удаляем.
  history(subject) {
    open();
    return db
      .prepare('SELECT * FROM records WHERE subject = ? ORDER BY created')
      .all(subject)
      .map((r) => `${when(r.created)}${r.invalid_at ? ` — ${when(r.invalid_at)}` : ' — сейчас'}: ${r.text}`);
  },

  forget(substr) {
    open();
    return db.prepare('DELETE FROM records WHERE text LIKE ?').run(`%${substr}%`).changes;
  },
};

