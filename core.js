// core.js — один ход разговора, независимо от транспорта.
//
// До этого этапа весь конвейер жил внутри HTTP-обработчика, и веб-чат был
// единственным способом с ней поговорить. Теперь ход вызывается и из веба, и из
// телеграма одним и тем же вызовом, а транспорт занимается только доставкой.
//
// Очередь здесь не для красоты: аккаунт DeepSeek один, и он отвечает «слишком
// частые сообщения» уже на четвёртой реплике подряд. Поэтому наверх уходит строго
// один запрос за раз, с выдержкой между ними. Если ей пишут пятеро, они встают в
// очередь — как и у живого человека, который физически не отвечает всем сразу.

const crypto = require('crypto');

const composer = require('./composer');
const memory = require('./memory');
const filter = require('./filter');
const mood = require('./mood');
const upstream = require('./upstream');
const people = require('./people');

const HISTORY_TURNS = Number(process.env.REM_HISTORY_TURNS) || 24;
// Сколько реплик реально уходит в модель. River.ai — обычный stateless API: прошлый
// чат он не помнит, поэтому историю досылаем сами. Раньше её не слали, потому что
// локальный прокси держал сессию на своей стороне.
const SEND_TURNS = Number(process.env.REM_SEND_TURNS) || 20;
const SESSION_TURNS = Number(process.env.REM_SESSION_TURNS) || 40;
// Пауза между обращениями к DeepSeek. Меньше — начинаются отказы по частоте.
const PACE_MS = Number(process.env.REM_PACE_MS) || 7000;

// Контекст сервера Santa Maria подключается ТОЛЬКО в этом групповом чате.
// В остальных группах и в личке его нет. Значение — chatId группы (как приходит
// в Telegram: для мегагруппы это «-100…»). Настраивается переменной окружения.
const SANTA_MARIA_CHAT = String(process.env.REM_SANTA_CHAT || '-1005632949891');

let _groupCtxCache = '';
function readGroupContext() {
  if (_groupCtxCache) return _groupCtxCache;
  try {
    _groupCtxCache = require('fs')
      .readFileSync(require('path').join(require('./paths').KNOWLEDGE_DIR, 'groups', 'santa-maria.md'), 'utf8')
      .trim();
  } catch {
    _groupCtxCache = '';
  }
  return _groupCtxCache;
}
const isSantaChat = (chat) => String(chat) === SANTA_MARIA_CHAT;

// Кэш для произвольных knowledge-файлов (по относительному пути).
const _textCache = new Map();
function readText(rel) {
  if (_textCache.has(rel)) return _textCache.get(rel);
  let v = '';
  try {
    v = require('fs').readFileSync(require('path').join(require('./paths').KNOWLEDGE_DIR, rel), 'utf8').trim();
  } catch {
    v = '';
  }
  _textCache.set(rel, v);
  return v;
}

// Правила сервера (для команды «Рэм закон»). Кэш на процесс.
let _rulesCache = '';
function readRules() {
  if (_rulesCache) return _rulesCache;
  try {
    _rulesCache = require('fs')
      .readFileSync(require('path').join(require('./paths').KNOWLEDGE_DIR, 'groups', 'santa-maria-rules.md'), 'utf8')
      .trim();
  } catch {
    _rulesCache = '';
  }
  return _rulesCache;
}

// Сводка того, что она знает о людях этой группы и о её внутренних шутках. Помимо
// профилей группы, подтягиваем то, что она уже знает о человеке из личных данных
// (people + память): если в группе есть «Wrath» — это тот же Wrath, что и в ЛС,
// и она должна узнавать его по имени, а не спрашивать «кто это».
function buildGroupMemory(chat, text = '') {
  try {
    const g = people.loadGroup(chat);
    const low = ` ${String(text).toLowerCase()} `;
    const profiles = Object.entries(g.profiles || {});

    // Карта «имя → ключ человека в people» для связи группового участника с личным.
    const peopleByName = new Map();
    try {
      for (const p of people.list()) {
        const n = String(p.name || '').split(/\s+/)[0].toLowerCase();
        if (n) peopleByName.set(n, p.id);
      }
    } catch {
      /* нет данных — обойдёмся профилями группы */
    }

    const mentioned = [];
    const rest = [];
    const roster = []; // просто «кто есть в чате»: имена
    for (const [key, prof] of profiles) {
      const name = prof.name || key;
      roster.push(name);
      const facts = (prof.facts || []).map((f) => f.text);
      // Личные знания о том же человеке (по совпадению имени) — тоже в копилку.
      const pid = peopleByName.get(String(name).split(/\s+/)[0].toLowerCase());
      if (pid) {
        try {
          const extra = memory.personFacts({ key: pid, text: '', limit: 4 });
          // personFacts синхронный? нет — он async в sqlite; берём только профиль тут,
          // личные факты добавляем отдельным синхронным снимком из brief (ниже).
          void extra;
        } catch {
          /* пропустим */
        }
      }
      const nameLc = String(name).toLowerCase();
      const hit = nameLc && low.includes(nameLc);
      const entry = { name, facts };
      (hit ? mentioned : rest).push(entry);
    }

    const lines = [];
    for (const e of mentioned.slice(0, 3)) {
      lines.push(e.facts.length ? `про ${e.name}: ${e.facts.join('; ')}` : `${e.name} — свой в этом чате`);
    }
    for (const e of rest.slice(0, 8)) {
      lines.push(e.facts.length ? `про ${e.name}: ${e.facts.join('; ')}` : `${e.name}`);
    }

    const memes = (g.memes || [])
      .slice()
      .sort((a, b) => (b.hits || 1) - (a.hits || 1))
      .slice(0, 6)
      .map((m) => m.text);

    const out = [];
    if (roster.length) {
      out.push(`В этом чате есть: ${[...new Set(roster)].slice(0, 20).join(', ')}.`);
    }
    if (lines.length) out.push(['Кого ты тут знаешь:', ...lines].join('\n'));
    if (memes.length) out.push(['Ваши внутренние шутки/обращения:', ...memes.map((m) => `- ${m}`)].join('\n'));
    return out.join('\n\n');
  } catch {
    return '';
  }
}

// Что подставить в «что ты знаешь про него». В группе берём память чата и, если
// это тот же человек, что и в личке (person.id), добавляем его личные факты —
// чтобы она узнавала знакомых и в беседе.
async function groupRecall({ thread, text, mem, person, group }) {
  const primary = await memory.get({ history: thread, text, person: mem });
  if (!group || mem === person.id) return primary;
  try {
    // Личное знание об этом человеке: и релевантное реплике, и «кто он такой»
    // (personFacts) — чтобы она узнавала знакомого в группе, а не спрашивала.
    const [personal, basics] = await Promise.all([
      memory.get({ history: thread, text, person: person.id }),
      memory.personFacts({ key: person.id, text, limit: 4 }),
    ]);
    const parts = [primary, personal, basics].filter(Boolean);
    if (!parts.length) return '';
    // Склеиваем без дублей строк.
    const seen = new Set();
    const out = [];
    for (const block of parts) {
      for (const line of block.split('\n')) {
        if (!line.trim() || seen.has(line)) continue;
        seen.add(line);
        out.push(line);
      }
    }
    return out.join('\n');
  } catch {
    return primary;
  }
}

const clamp = people.clamp;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let chain = Promise.resolve();
let lastCall = 0;
let queued = 0;

// Все обращения наверх идут через эту воронку: по одному и не чаще, чем раз в PACE_MS.
function enqueue(task) {
  queued += 1;
  const run = chain.then(async () => {
    const wait = PACE_MS - (Date.now() - lastCall);
    if (wait > 0) await sleep(wait);
    try {
      return await task();
    } finally {
      lastCall = Date.now();
      queued -= 1;
    }
  });
  // Ошибка одного хода не должна рвать очередь для остальных.
  chain = run.then(
    () => {},
    () => {}
  );
  return run;
}

const queueLength = () => queued;

const CONSOLIDATION_RULES =
  'Вот записи твоей памяти о собеседнике: номер, тема, вид, вес, текст.\n' +
  'Приведи их в порядок. Отвечай ТОЛЬКО строками вида:\n' +
  'СЛИТЬ: 3, 7 -> объединённый текст\n' +
  'УСТАРЕЛО: 5\n' +
  'ВЕС: 9 -> 5\n' +
  'Сливай только настоящие дубликаты и части одного и того же факта. Помечай ' +
  'устаревшим то, что потеряло смысл или противоречит более свежей записи. ' +
  'Вес от 1 до 5: 5 — забывать нельзя, 1 — мелочь. Ничего не выдумывай и новых ' +
  'записей не добавляй. Если править нечего, ответь одним словом: нечего.';

// Смена веб-сессии DeepSeek у конкретного собеседника. Чат на той стороне не
// бесконечен, и лучше сменить его самим — сжав разговор в эпизод — чем однажды
// обнаружить, что сессия умерла и вся переписка для неё исчезла.
async function rotateSession(person, model) {
  try {
    // Сжимаем именно ту переписку, что привела к ротации (в группе — её чат).
    const lines = (person._rotateThread || []).map((m) => `${m.role === 'user' ? 'он' : 'ты'}: ${m.content}`);
    const summary = await upstream.chatStream({
      messages: [
        {
          role: 'system',
          content:
            'Сожми ваш разговор в 5-7 коротких строк для собственной памяти: кто он, ' +
            'что рассказал о себе, о чём вы говорили, на чём остановились, как ты к нему ' +
            'относишься. Только суть, без вежливости и без обращения к нему.',
        },
        ...(lines.length ? [{ role: 'user', content: lines.join('\n') }] : []),
      ],
      sessionId: person.sessionId,
      model,
    });
    await memory.addEpisode(
      filter.stripCosmetic(mood.parseState(summary.trim()).clean).text,
      person.id
    );
  } catch (err) {
    console.log(`[${person.id}] не удалось сжать разговор: ${err.message}`);
  }

  try {
    const batch = memory.batchForConsolidation(25, person.id);
    if (batch) {
      const raw = await upstream.chatStream({
        messages: [
          { role: 'system', content: CONSOLIDATION_RULES },
          { role: 'user', content: batch },
        ],
        sessionId: `rem-memory-${crypto.randomUUID()}`,
        model,
      });
      const r = memory.applyConsolidation(raw);
      console.log(`[${person.id}] память: слито ${r.merged}, погашено ${r.retired}, вес ${r.reweighted}`);
    }
  } catch (err) {
    console.log(`[${person.id}] проход слияния не удался: ${err.message}`);
  }

  person.sessionId = `rem-${people.safeId(person.id)}-${crypto.randomUUID().slice(0, 8)}`;
  person.sessionTurns = 0;
  person.needBrief = true;
}

// Когда ей будет позволено написать первой. Пороги разные и растут: пропущенное
// сообщение — ещё не повод обижаться, но и долбить в тишину она не станет.
//
//   он написал        → напомнит о себе примерно через час
//   он не ответил     → следующая попытка примерно через десять часов
//   и снова не ответил → всё, больше не пишет; ждёт его сама
//
// Пороги с разбросом: ровно через час и ровно через десять — поведение будильника,
// а не человека, который то занят, то забыл, то передумал писать.
const PING_STEPS = [
  [45, 80], // минуты: первая попытка
  [8 * 60, 13 * 60], // вторая
];
const PING_LIMIT = PING_STEPS.length;

// «Просто поболтать» в группе: раз в примерно 3 часа она может сама вставить
// реплику в активную группу — высказать мнение по тому, о чём там говорили, или
// пошутить. Это не напоминание о себе и не ультиматум, а обычная болтовня живого
// человека. Отдельно от PING_STEPS — иначе оба механизма складывались бы в спам.
const IDLE_CHAT_EVERY_MS = Number(process.env.REM_IDLE_CHAT_MS) || 3 * 60 * 60 * 1000;
const IDLE_CHAT_JITTER_MS = Number(process.env.REM_IDLE_CHAT_JITTER_MS) || 40 * 60 * 1000;
const IDLE_CHAT_ACTIVE_MS = Number(process.env.REM_IDLE_CHAT_ACTIVE_MS) || 12 * 60 * 60 * 1000;

function scheduleNextPing(person) {
  const step = PING_STEPS[person.pingsSinceHim];
  if (!step) {
    person.nextPingAfter = 0; // попытки исчерпаны, ждём его хода
    return;
  }
  const [minMin, maxMin] = step;
  person.nextPingAfter = Date.now() + (minMin + Math.random() * (maxMin - minMin)) * 60000;
}

// «Просто поболтать» раз в ~3 часа: ставим время и слегка размазываем, чтобы у
// всех не совпадало на минуту и не выглядело кроном.
function scheduleIdleChat(person, now = Date.now()) {
  const jitter = (Math.random() * 2 - 1) * IDLE_CHAT_JITTER_MS;
  person.nextIdleChat = Math.max(now, now + IDLE_CHAT_EVERY_MS + jitter);
}

// Сборка промпта для одного хода. Вынесено отдельно, потому что нужно и на ответ,
// и на реплику по своей инициативе.
async function compose({ person, global, text, sendTurns, history, memPerson, chat = '0', toxic = false }) {
  // history — реплики именно текущего чата (в группе у каждого чата своя лента).
  // person.history — «основная» лента; на случай, если чат пришёл пустым.
  const thread = (history && history.length ? history : person.history).slice(-HISTORY_TURNS);
  const group = String(chat) !== '0';
  const santa = isSantaChat(chat);
  const gap = mood.gapPhrase(person.lastSeen ? Date.now() - person.lastSeen : 0);
  // Пространство памяти: собеседник + чат. Один и тот же человек в разных
  // беседах — это разные контексты, и знания не должны перетекать между ними.
  const mem = memPerson || person.id;

  // «А что слышно про Мишу?» — если Миша ей знаком, достаём его память, а не
  // отвечаем в пустоту. Имя ищем только явное, по-настоящему знакомому.
  const other = text ? memory.findPersonByName({ text, exclude: mem }) : null;
  const otherFacts = other ? await memory.personFacts({ key: other.key, text, limit: 6 }) : '';

  // Что она уже знает про участников этой группы и про её внутренние шутки.
  let groupMemory = group ? buildGroupMemory(chat, text) : '';
  // Общий контекст групповой беседы: последние сообщения ВСЕХ участников (не
  // только те, что адресованы ей). Важно для понимания общей картины, но модель
  // должна брать из этого только то, что по теме к текущей реплике.
  let groupTranscript = '';
  if (group) {
    try {
      const g = people.loadGroup(chat);
      const lines = (g.history || [])
        .slice(-24)
        .map((m) => `${m.role === 'assistant' ? 'ты' : m.name || 'кто-то'}: ${m.content}`)
        .join('\n');
      if (lines) groupTranscript = lines;
    } catch {
      /* нет истории — не страшно */
    }
  }
  // Если в группе всплыло имя знакомого — явно скажем, что это тот же человек,
  // что и в личке/памяти. Иначе она отвечает «не знаю кто это», хотя знает его.
  if (group && other) {
    groupMemory +=
      `\n\nВ этом чате ${other.name} — тот же человек, что ты знаешь (не чужой). ` +
      (otherFacts ? `Вот что ты о нём помнишь:\n${otherFacts}` : 'Ты его знаешь, он свой.');
  }

  // Пол собеседника (по имени, если не задан) — чтобы обращаться «она/он» верно.
  const myGender = person.gender || people.guessGender(person.name);
  let genderHint = '';
  if (myGender) {
    genderHint = `Ты говоришь сейчас с ${myGender === 'f' ? 'девушкой (обращайся к ней в женском роде)' : 'парнем (обращайся к нему в мужском роде)'}.`;
  }

  // Как зовут человека, которому она сейчас отвечает (без «тыка-в-воздух»): даём
  // имя, чтобы иногда обращаться по нему — особенно в группе, где много людей.
  const senderName = String(person.name || '').trim();
  let nameHint = '';
  if (senderName && group) {
    nameHint =
      `Сейчас тебе пишет «${senderName}». Отвечай ему. В группе важно, к кому ты ` +
      `обращаешься, поэтому ЧАСТО зови по имени в начале («${senderName}, ...»), но ` +
      'не в каждой реплике подряд — чтобы не звучало как робот. Если пойдёт серия ' +
      'ответов одному человеку, имя можно опускать.';
  } else if (senderName) {
    nameHint = `Собеседника зовут «${senderName}» (по нику). Иногда можешь обратиться по имени.`;
  }

  return composer.build({
    history: thread,
    state: {
      trust: person.trust,
      patience: person.patience,
      mood: global.mood,
      busy: mood.busyNow(),
      gap,
      stale: mood.staleDetails(thread),
      sticky: person.sticky,
      genderHint,
      nameHint,
      refs: await memory.refs({ text }),
      gossip: text ? await memory.gossip({ text, person: mem }) : '',
      brief: await memory.brief(4, mem),
      // О ком речь и что о нём помнится. Подпись — чтобы не спутать с текущим.
      otherName: other ? other.name : '',
      otherFacts,
      // В режиме токсика дружелюбные примеры не берём — они тянут тон в мягкость.
      examples: toxic ? [] : await memory.rag({ text, kind: 'пример', limit: 8 }),
      badExamples: toxic ? [] : await memory.rag({ text, kind: 'стоп', limit: 4 }),
      // Контекст сервера — только для Santa Maria. В других группах и в личке
      // его нет, чтобы она не думала, что весь мир — это GTA RP.
      groupContext: santa ? readGroupContext() : '',
      group,
      santa,
      groupMemory,
      groupTranscript,
      // Токсик-режим: отдельный характер, отдельная ветка (mem уже изолирован).
      toxic,
      toxicContext: toxic ? readText('persona/toxic.md') : '',
    },
    recall: await groupRecall({ thread, text, mem, person, group }),
    sendTurns,
  });
}

// Один ход: его реплика на входе, её сообщения на выходе.
//
// chat — идентификатор конкретного чата (личка '0', группа — её chat_id). У
// каждого чата своя лента и своё пространство памяти: в группе она помнит каждого
// человека отдельно, но не тянет в беседу личные признания из лички.
async function reply({ id, name = '', text, chat = '0', chimed = false, onEvent = () => {} }) {
  const person = people.load(id, name);
  const global = people.loadGlobal();
  const chatKey = String(chat);

  // Режим токсика: отдельная ветка памяти и отдельная лента. Всё, что происходит
  // в этом режиме, живёт в «токсичной» ветке, чтобы после отключения она «не
  // помнила» сказанного и обычные отношения вернулись в прежнее русло.
  const toxic = people.isToxic(chatKey);
  const threadKey = toxic ? `${chatKey}@toxic` : chatKey;

  if (!person.chats[threadKey]) person.chats[threadKey] = [];
  const thread = person.chats[threadKey];
  // Память хранится отдельно на каждого человека в каждом чате: в группе «что
  // рассказал один» не должно всплывать в разговоре с другим.
  const memPerson = toxic
    ? `${person.id}@toxic`
    : chatKey === '0'
      ? person.id
      : `${person.id}@${chatKey}`;

  thread.push({ role: 'user', content: text, ts: Date.now() });
  // Основную ленту (person.history) ведём ТОЛЬКО для лички и НЕ в токсик-режиме:
  // в токсике всё остаётся в изолированной ветке, чтобы потом «не помнить».
  if (chatKey === '0' && !toxic) {
    person.history.push({ role: 'user', content: text, ts: Date.now() });
  }
  if (!toxic) {
    person.patience = clamp(person.patience + mood.patienceDelta(text, thread), 0, 100);
    person.lastSeen = Date.now();
    person.pingsSinceHim = 0;
  }
  people.save(person);

  const built = await compose({
    person,
    global,
    text,
    history: thread,
    memPerson,
    chat: chatKey,
    toxic,
    sendTurns: Math.max(8, Math.min(SEND_TURNS, HISTORY_TURNS)),
  });
  person.needBrief = false;
  person.sticky = built.sticky;

  // Редкая «вставка» в чужую беседу: её никто не спрашивал, поэтому реплика
  // должна быть короткой и по делу — подколка/реакция, а не развёрнутый ответ.
  if (chimed) {
    built.messages.push({
      role: 'system',
      content:
        'Тебя прямо не спрашивали, ты просто вклинилась в беседу. Одна короткая ' +
        'реплика по поводу сказанного — реакция, мнение или шутка. Без приветствий ' +
        'и без попыток завязать разговор с нуля.',
    });
  }

  const raw = await enqueue(() =>
    upstream.chatStreamPatient({
      messages: built.messages,
      sessionId: person.sessionId,
      model: global.model,
      onWait: ({ attempt, wait, message }) => {
        console.log(`[${person.id}] апстрим молчит (${message.slice(0, 60)}), попытка ${attempt}`);
        onEvent({ waiting: true, attempt, wait });
      },
    })
  );

  // В группе вынимаем её служебные теги (реакция, ник, «про кого», мем) — до
  // разбора состояния, чтобы они не попали в текст ответа.
  const groupTags = chatKey !== '0' ? parseGroupTags(raw) : null;
  const rawClean = groupTags ? groupTags.clean : raw;

  const parsed = mood.parseState(rawClean.trim());
  const cosmetic = filter.stripCosmetic(parsed.clean);
  let text_ = cosmetic.text;
  let dMood = parsed.dMood;
  let dTrust = parsed.dTrust;
  let facts = parsed.facts;
  const problems = [...cosmetic.hits];
  let regenerated = false;

  // Сохраняем найденное про участников и мемы в профиль группы.
  if (groupTags) {
    for (const n of groupTags.nicks) {
      people.memberProfile({ chat: chatKey, senderId: id, name, fact: `ник: ${n.nick}` });
    }
    for (const a of groupTags.about) {
      // «про X» — если X совпадает с текущим автором, пишем в его профиль; иначе
      // сохраняем как заметку о другом участнике по имени.
      const same = a.who.toLowerCase() === String(name || '').toLowerCase();
      people.memberProfile({
        chat: chatKey,
        senderId: same ? id : a.who,
        name: a.who,
        fact: a.fact,
      });
    }
    for (const meme of groupTags.memes) people.addMeme({ chat: chatKey, text: meme });
  }

  // Смысловой срыв вычистить нельзя — испорчен сам ответ. Один шанс переписать.
  const semantic = filter.findSemantic(text_);
  if (semantic.length) {
    problems.push(...semantic);
    const nudge = {
      role: 'system',
      content:
        `Предыдущая попытка ответа была испорчена: ${semantic.join(', ')}. ` +
        'Ответь заново — коротко, живой речью, строчными буквами, без списков, ' +
        'без вежливых формул и не выходя из себя самой.',
    };
    const retryParsed = mood.parseState(
      (
        await enqueue(() =>
          upstream.chatStreamPatient({
            messages: [...built.messages, nudge],
            sessionId: person.sessionId,
            model: global.model,
          })
        )
      ).trim()
    );
    const retry = filter.stripCosmetic(retryParsed.clean);
    if (retry.text && filter.findSemantic(retry.text).length === 0) {
      text_ = retry.text;
      dMood = retryParsed.dMood;
      dTrust = retryParsed.dTrust;
      facts = retryParsed.facts;
      regenerated = true;
    }
  }

  // Один и тот же зачин в двух репликах подряд — самый заметный тик.
  const prev = [...thread].reverse().find((m) => m.role === 'assistant');
  const deduped = filter.dedupeOpener(text_, prev?.content);
  if (deduped !== text_) {
    problems.push('повтор зачина');
    text_ = deduped;
  }

  const segments = filter.segments(text_);
  const answer = {
    role: 'assistant',
    content: text_,
    segments: segments.map((s) => s.text),
    ts: Date.now(),
  };
  thread.push(answer);
  if (chatKey === '0') person.history.push(answer); // главная лента — только личка

  // Имя и возраст ловим ещё и регуляркой: модель кладёт их в служебную строку не
  // каждый раз, а терять их нельзя.
  const merged = new Map();
  for (const f of [...facts, ...mood.hardFacts(text)]) merged.set(f.text, f);
  const collected = [...merged.values()];
  await memory.put({ facts: collected, person: person.id });

  global.mood = clamp(global.mood + dMood, -100, 100);
  person.trust = clamp(person.trust + dTrust, -100, 100);
  person.patience = clamp(person.patience + 2, 0, 100);
  scheduleNextPing(person);
  person.sessionTurns += 1;
  if (person.sessionTurns >= SESSION_TURNS) {
    person._rotateThread = thread;
    await rotateSession(person, global.model);
    delete person._rotateThread;
    person.needBrief = false;
  }

  people.saveGlobal(global);
  people.save(person);

  return {
    segments,
    meta: {
      promptChars: built.chars,
      examples: built.examples,
      blocks: built.blocks,
      problems,
      regenerated,
      reported: parsed.reported,
      facts: collected.map((f) => `${f.kind}: ${f.text}`),
      state: { mood: global.mood, trust: person.trust, patience: person.patience },
      reaction: groupTags ? groupTags.reaction : '',
      queue: queueLength(),
    },
  };
}

// Запомнить сказанное в группе, даже если к ней не обращались. Так «болтовня по
// истории» видит реальную беседу, а не только её собственные реплики.
function observeGroup({ chat, senderId = '', name = '', text = '' }) {
  if (!chat || !text) return;
  people.appendGroup({ chat, text, name });
}

// Служебные теги, которые модель может ставить в ответе в группе:
//   [[реакция: 🔥]]        — какую эмодзи-реакцию поставить на сообщение
//   [[ник: <имя> = <ник>]] — РП-ник/погоняло участника
//   [[про <имя>: <факт>]]  — что запомнить об участнике (занятие, ссора и т.п.)
//   [[мем: <текст>]]       — внутренняя шутка/повторяющийся мем компании
// Возвращает найденное + текст без этих тегов.
function parseGroupTags(raw) {
  const out = { reaction: '', nicks: [], about: [], memes: [], clean: String(raw || '') };
  const R = /\[\[\s*реакци[яи]\s*:\s*([^\]\s]{1,8})\s*\]\]/gi;
  const NK = /\[\[\s*ник\s*:\s*([^=\]]{1,40})\s*=\s*([^\]]{1,40})\]\]/gi;
  const AB = /\[\[\s*про\s+([^\]:]{1,40})\s*:\s*([^\]]{2,240})\]\]/gi;
  const MM = /\[\[\s*мем\s*:\s*([^\]]{4,200})\]\]/gi;
  let m;
  while ((m = R.exec(out.clean))) out.reaction = m[1].trim();
  while ((m = NK.exec(out.clean))) out.nicks.push({ who: m[1].trim(), nick: m[2].trim() });
  while ((m = AB.exec(out.clean))) out.about.push({ who: m[1].trim(), fact: m[2].trim() });
  while ((m = MM.exec(out.clean))) out.memes.push(m[1].trim());
  out.clean = out.clean
    .replace(R, '')
    .replace(NK, '')
    .replace(AB, '')
    .replace(MM, '')
    .replace(/\s+/g, ' ')
    .trim();
  return out;
}

// Реакция на вход/выход участника в группе. На добавление — шутливое приветствие,
// на исключение — сарказм. Собирается моделью в характере, но с чёткой задачей.
async function reactToMembership({ kind, who, chat = '0' }) {
  const global = people.loadGlobal();
  const santa = isSantaChat(chat);
  const context = santa ? readGroupContext() : '';

  const sys = [
    context,
    '# ЗАДАЧА',
    kind === 'add'
      ? `В группу добавили: ${who}. Поздоровайся по-свойски и с шуткой — коротко, ` +
        'одна-две фразы, живой речью, строчными, без списков и без официоза.'
      : `Из группы ушёл/исключили: ${who}. Отреагируй саркастично, с иронией — ` +
        'коротко, одна-две фразы, живой речью, строчными, без злости и без морали.',
  ]
    .filter(Boolean)
    .join('\n\n');

  let raw;
  try {
    raw = await enqueue(() =>
      upstream.chatStreamPatient({
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: kind === 'add' ? `${who} зашёл в чат` : `${who} вышел из чата` },
        ],
        sessionId: `rem-member-${chat}-${crypto.randomUUID().slice(0, 6)}`,
        model: global.model,
      })
    );
  } catch (err) {
    console.log(`[service] модель не ответила: ${err.message}`);
    // Запасной вариант, если модель недоступна.
    const fallback =
      kind === 'add' ? `о, ${who}, заходи, устраивайся` : `${who} свалил. ну и ладно`;
    return { segments: filter.segments(fallback) };
  }

  const clean = filter.stripCosmetic(mood.parseState(raw.trim()).clean).text;
  const finalText = clean || (kind === 'add' ? `о, ${who}, заходи` : `${who} свалил. ну и ладно`);
  return { segments: filter.segments(finalText) };
}

// «Рэм закон <ситуация>»: разбор по правилам сервера. Без ситуации — просит
// описать. С ситуацией — читает правила и выносит, кто прав/кто нарушил.
async function lawVerdict({ situation = '', chat = '0' }) {
  const global = people.loadGlobal();
  const rules = readRules();
  const context = isSantaChat(chat) ? readGroupContext() : '';

  if (!situation.trim()) {
    const ask = filter.segments('так, у меня правила штата под рукой. расскажи, что случилось — кто, что сделал и как, и я разберу, кто прав');
    return { segments: ask };
  }

  const sys = [
    context,
    '# ПРАВИЛА ШТАТА (используй их при разборе)',
    rules || 'Правил под рукой нет.',
    '',
    '# ЗАДАЧА',
    'Тебя попросили разобрать ситуацию по правилам Santa Maria. Есть два слоя:',
    '1) Правила сервера (пункты 5.x, 6.x, DM/PG/NLR и т.п.) — за нарушения,',
    '   связанные с игрой/отыгровкой; 2) Уголовный кодекс (статьи 2.x, 3.x…) — за',
    '   IC-преступления персонажей. Разбери ситуацию и там, и там, где уместно.',
    'Назови конкретные пункты и статьи с номерами, объясни, кто прав, кто нарушил,',
    'и что грозит. Учти обстоятельства (например, необходимая оборона 1.6 снимает',
    'ответственность). Говори по-человечески, в своём тёплом характере, можно с лёгкой',
    'шуткой, но по делу и беспристрастно. Если данных не хватает — так и скажи.',
    'Коротко: 2-4 фразы.',
  ]
    .filter(Boolean)
    .join('\n');

  let raw;
  try {
    raw = await enqueue(() =>
      upstream.chatStreamPatient({
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: situation.slice(0, 1200) },
        ],
        sessionId: `rem-law-${chat}-${crypto.randomUUID().slice(0, 6)}`,
        model: global.model,
      })
    );
  } catch (err) {
    console.log(`[law] модель не ответила: ${err.message}`);
    return { segments: filter.segments('правила есть, а связи нет. повтори чуть позже') };
  }

  const clean = filter.stripCosmetic(mood.parseState(raw.trim()).clean).text;
  return { segments: filter.segments(clean || 'хз, по правилам чётко не прописано') };
}

// Вечерняя сводка: раз в день, ~в 23:00, собрать статистику чата за сегодня,
// выделить пару человек и придумать им забавные описания по поведению. Собирается
// только из реальных сообщений сегодняшнего дня; если скучно — не постим.
async function dailySummary({ chat, force = false }) {
  const global = people.loadGlobal();
  const group = people.loadGroup(chat);
  const now = Date.now();
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const from = dayStart.getTime();

  // Не чаще раза в сутки (кроме принудительного теста). Отметку храним отдельным
  // файлом, чтобы параллельные записи истории её не затирали.
  const markFile = require('path').join(require('./paths').DATA_DIR, 'daily', `${people.safeId(chat)}.json`);
  let lastDailyAt = 0;
  try {
    lastDailyAt = Number(JSON.parse(require('fs').readFileSync(markFile, 'utf8')).at) || 0;
  } catch {
    /* ещё не было */
  }
  if (!force && lastDailyAt && lastDailyAt >= from) return null;

  const today = group.history.filter((m) => (m.ts || 0) >= from);
  if (today.length < 8) {
    console.log(`[daily] мало сообщений: ${today.length}`);
    return null;
  }

  // Считаем активность по именам (кто сколько реплик написал).
  const counts = new Map();
  for (const m of today) {
    if (m.role !== 'user') continue;
    const name = (m.name || '').trim();
    if (!name) continue;
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return null;

  // Текст дня для модели (кто что писал) — ограничим, чтобы не раздувать.
  const lines = today.slice(-120).map((m) => {
    const who = m.role === 'assistant' ? 'ты' : m.name || 'кто-то';
    return `${who}: ${m.content}`;
  });
  const transcript = lines.join('\n').slice(0, 6000);
  const top = ranked.slice(0, 6).map(([n, c]) => `${n} — ${c} сообщ.`).join(', ');

  const sys = [
    isSantaChat(chat) ? readGroupContext() : '',
    '# ЗАДАЧА: ВЕЧЕРНЯЯ СВОДКА ЧАТА — ОДНИМ СООБЩЕНИЕМ',
    'Ты подводишь итоги дня в этом чате. Собери ВСЁ в ОДИН текст (он уйдёт одним',
    'сообщением). Строки разделяй переносом строки. Живой речью, строчными, эмодзи',
    'по чуть-чуть. Структура ровно такая:',
    '1) Одна строка — общий вайб дня: о чём говорили и сколько было активности.',
    '2) 2-3 строки — по одному человеку на строку: «имя — забавное описание по его',
    '   реальному поведению за день». Метко и смешно, но по-доброму.',
    '3) ОБЯЗАТЕЛЬНО строка с «наградами дня» в формате: «награды: имя — самый X,',
    '   имя — главный Y». Придумай минимум ДВЕ награды (например «самый ноющий»,',
    '   «главный спамер», «философ дня», «шутник дня», «тихоня дня»). Не пропускай',
    '   этот пункт.',
    'Опирайся только на то, что реально было в чате. Не выдумывай событий.',
    `Счёт по людям (кто больше писал): ${top}`,
  ]
    .filter(Boolean)
    .join('\n');

  let raw;
  try {
    console.log(`[daily] запрос к модели, транскрипт ${transcript.length} симв.`);
    // Сводка — разовое событие, в общую очередь чата её не ставим: иначе она
    // ждёт за чужими ответами и может зависнуть. Шлём напрямую, с повторами.
    raw = await upstream.chatStreamPatient({
      messages: [
        { role: 'system', content: sys },
        { role: 'user', content: `Переписка за сегодня:\n"""\n${transcript}\n"""` },
      ],
      sessionId: `rem-daily-${chat}-${crypto.randomUUID().slice(0, 6)}`,
      model: global.model,
    });
    console.log(`[daily] модель ответила, ${raw.length} симв.`);
  } catch (err) {
    console.log(`[daily] модель не ответила: ${err.message}`);
    return null;
  }

  const clean = filter.stripCosmetic(mood.parseState(raw.trim()).clean).text;
  if (!clean) {
    console.log(`[daily] пустой после фильтра, raw len=${raw.length}`);
    return null;
  }

  try {
    require('fs').mkdirSync(require('path').dirname(markFile), { recursive: true });
    require('fs').writeFileSync(markFile, JSON.stringify({ at: now }), 'utf8');
  } catch {
    /* не критично */
  }
  // Всё в ОДНОМ сообщении: не дробим на сегменты, сохраняем переносы строк, чтобы
  // это выглядело цельной сводкой, а не чередой коротких реплик.
  return { segments: [{ text: clean.trim(), delay: 0 }], chat };
}

// «Рэм рейтинг»: список участников группы и её отношение к каждому. Отношение —
// это trust из people (общий на собеседника), но в группе у людей может не быть
// отдельного доверия: тогда берём базовое и показываем прогресс-шкалу.
function ratingBar(value) {
  // значение -100..100 → 0..10 делений
  const n = Math.round(((value + 100) / 200) * 10);
  const full = Math.max(0, Math.min(10, n));
  return '▰'.repeat(full) + '▱'.repeat(10 - full);
}
function ratingWord(v) {
  if (v <= -50) return 'обожает ненавидеть';
  if (v <= -15) return 'терпит скрипя зубами';
  if (v < 15) return 'нейтрально';
  if (v < 40) return 'тёплое, дружеское';
  if (v < 70) return 'хорошо относится';
  return 'души не чает';
}
function groupRating({ chat }) {
  const g = people.loadGroup(chat);
  const profiles = g.profiles || {};
  // Собираем имена участников из профилей группы + тех, кто писал в истории.
  const byId = new Map(); // senderId (tg-XXX) -> name
  for (const [key, prof] of Object.entries(profiles)) {
    if (prof?.name) byId.set(String(key), prof.name);
  }
  for (const m of g.history || []) {
    if (m.role === 'user' && m.name) {
      // имя без id — только если ещё нет
      const has = [...byId.values()].some((n) => n.toLowerCase() === m.name.toLowerCase());
      if (!has) byId.set(m.name.toLowerCase(), m.name);
    }
  }
  if (!byId.size) {
    return { segments: [{ text: 'пока никого толком не знаю, не с кем рейтинг строить', delay: 0 }] };
  }
  // trust берём из people по совпадению id или имени.
  const all = new Map();
  for (const p of people.list()) all.set(String(p.id), p);
  const rows = [];
  for (const [key, name] of byId) {
    const pid = key.startsWith('tg-') ? key : null;
    let person = pid ? all.get(pid) : null;
    if (!person) {
      person = [...all.values()].find(
        (p) => String(p.name || '').toLowerCase() === String(name).toLowerCase()
      );
    }
    const trust = person ? people.clamp(Number(person.trust) || 0, -100, 100) : 10;
    rows.push({ name, trust });
  }
  rows.sort((a, b) => b.trust - a.trust);
  const lines = rows.map((r) => `${r.name} — ${ratingBar(r.trust)} ${r.trust > 0 ? '+' : ''}${r.trust} (${ratingWord(r.trust)})`);
  const text = `мой рейтинг вас, как я к кому отношусь:\n${lines.join('\n')}`;
  return { segments: [{ text, delay: 0 }] };
}

// Выбрать, в какую группу вклиниться: самая свежая, где недавно говорили, и где
// уже наступило её время. В давно забытые беседы просто так не лезем — это спам.
function pickIdleGroup(now = Date.now()) {
  let dir;
  try {
    dir = require('fs').readdirSync(require('path').join(require('./paths').DATA_DIR, 'groups'));
  } catch {
    return null;
  }
  let best = null;
  for (const f of dir) {
    if (!f.endsWith('.json')) continue;
    const chat = f.replace(/\.json$/, '');
    const g = people.loadGroup(chat);
    if (!g.history.length) continue;
    if (now - g.lastActive > IDLE_CHAT_ACTIVE_MS) continue; // уснувшая беседа
    // Если время ещё не выставляли — считаем, что оно наступило: группа активна
    // и есть о чём говорить. Время на следующий раз поставим после отправки.
    if (g.nextIdleChat && now < g.nextIdleChat) continue; // ещё не её время
    if (!best || g.lastActive > best.lastActive) best = g;
  }
  return best;
}

// Просто болтовня по своей инициативе: раз в ~3 часа она может сама вклиниться в
// недавно живую группу, опираясь на историю беседы — высказать мнение, пошутить,
// отреагировать. В личку не лезет — там работает maybePing.
async function maybeIdleChat() {
  const global = people.loadGlobal();
  if (!global.proactive) return null;

  const hour = new Date().getHours();
  const awake = hour >= 12 || hour <= 5; // сова: с полудня до пяти утра
  if (!awake) return null;

  const now = Date.now();
  const group = pickIdleGroup(now);
  if (!group) return null;

  // История группы для модели: «имя: реплика», её слова — как «ты».
  const lines = group.history.slice(-30).map((m) => {
    const who = m.role === 'assistant' ? 'ты' : m.name || 'кто-то';
    return `${who}: ${m.content}`;
  });
  const transcript = lines.join('\n');

  // Собираем промпт от «основной» личности, но подставляем историю группы.
  const mem = `group-${group.chat}`;
  const built = await compose({
    person: { id: mem, history: group.history, trust: 10, patience: 100, sticky: {} },
    global,
    text: '',
    history: group.history,
    memPerson: mem,
    chat: group.chat,
    sendTurns: 0,
  });

  const nudge = {
    role: 'system',
    content:
      'Ты сама, без вопроса, вставляешь реплику в групповой чат — как живой человек, ' +
      'который читал переписку и решил вклиниться. Вот о чём тут недавно говорили:\n' +
      `"""\n${transcript}\n"""\n` +
      'Опирайся на эту беседу: выскажи своё мнение по теме, подколи, пошути, отреагируй ' +
      'на последнее сообщение. Одна короткая реплика, живой речью, строчными буквами, без ' +
      'списков и вежливых формул. Не здоровайся, не начинай с нуля. Не пересказывай ' +
      'историю — только живая вставка по существу.',
  };

  let raw;
  try {
    raw = await enqueue(() =>
      upstream.chatStream({
        messages: [...built.messages, nudge],
        sessionId: `rem-group-${group.chat}`,
        model: global.model,
      })
    );
  } catch (err) {
    console.log(`[группа ${group.chat}] болтовня не удалась: ${err.message}`);
    return null;
  }

  const clean = filter.stripCosmetic(mood.parseState(raw.trim()).clean).text;
  if (!clean) return null;

  const segments = filter.segments(clean);
  people.appendGroupAssistant({ chat: group.chat, text: clean });

  // Следующий раз — через ~3 часа с разбросом.
  const g = people.loadGroup(group.chat);
  g.nextIdleChat = now + IDLE_CHAT_EVERY_MS + (Math.random() * 2 - 1) * IDLE_CHAT_JITTER_MS;
  people.saveGroup(g);

  return { segments, chat: group.chat };
}

// Реплика по своей инициативе. Первой в незнакомый чат она не лезет никогда:
// пишет только тому, кто написал ей сам, и только если тот замолчал надолго.
async function maybePing({ id, name = '' }) {
  const global = people.loadGlobal();
  if (!global.proactive) return null;

  const person = people.load(id, name);

  // Напоминание в личку — ТОЛЬКО тем, кто писал ей именно в личку. Иначе она
  // лезет в ЛС к людям, которые всего лишь болтали в группе (их реплики тоже
  // лежат в person.history). Ключ личного чата — '0'.
  const dm = person.chats['0'] || [];
  if (!dm.some((m) => m.role === 'user')) return null; // в личке он ни разу не писал

  const last = dm[dm.length - 1];
  if (!last) return null; // разговора ещё не было — молчим

  const hour = new Date().getHours();
  const awake = hour >= 12 || hour <= 5; // сова: с полудня до пяти утра
  if (!awake) return null;
  if (person.pingsSinceHim >= PING_LIMIT) return null; // попытки исчерпаны
  if (!person.nextPingAfter || Date.now() < person.nextPingAfter) return null;

  const idleMin = Math.round((Date.now() - (last.ts || Date.now())) / 60000);
  const built = await compose({
    person,
    global,
    text: '',
    history: dm,
    sendTurns: Math.max(8, Math.min(SEND_TURNS, HISTORY_TURNS)),
  });
  const nudge = {
    role: 'system',
    content:
      `Он молчит ${idleMin} минут. Напиши ему сама — одну короткую реплику: подколка, ` +
      'вопрос ни о чём, жалоба на бытовое или просто «живой?». Не здоровайся заново ' +
      'и не начинай разговор с нуля, вы уже общаетесь.',
  };

  let raw;
  try {
    raw = await enqueue(() =>
      upstream.chatStream({
        messages: [...built.messages, nudge],
        sessionId: person.sessionId,
        model: global.model,
      })
    );
  } catch (err) {
    console.log(`[${person.id}] реплика по своей инициативе не удалась: ${err.message}`);
    return null;
  }

  const clean = filter.stripCosmetic(mood.parseState(raw.trim()).clean).text;
  if (!clean) return null;

  const segments = filter.segments(clean);
  const answer = {
    role: 'assistant',
    content: clean,
    segments: segments.map((s) => s.text),
    ts: Date.now(),
    ping: true,
  };
  const lastChat = person.chats['0'] ? person.chats['0'] : null;
  if (lastChat) lastChat.push(answer);
  person.history.push(answer);
  person.pingsSinceHim += 1;
  person.everWrote = true;
  // Счётчик уже увеличен, поэтому следующий порог берётся с новой ступени.
  scheduleNextPing(person);
  people.save(person);

  return { segments };
}

module.exports = {
  reply,
  maybePing,
  maybeIdleChat,
  observeGroup,
  reactToMembership,
  lawVerdict,
  dailySummary,
  groupRating,
  queueLength,
};


