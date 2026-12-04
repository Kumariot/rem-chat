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

// «Просто поболтать»: раз в примерно час она может сама чиркнуть реплику в
// активный чат, даже если её ничего не спрашивали. Это не напоминание о себе и не
// ультиматум, а обычная болтовня: «а я щас кота на подоконнике застала…».
// Отдельно от PING_STEPS — иначе оба механизма складывались бы в спам.
const IDLE_CHAT_EVERY_MS = Number(process.env.REM_IDLE_CHAT_MS) || 60 * 60 * 1000;
const IDLE_CHAT_JITTER_MS = Number(process.env.REM_IDLE_CHAT_JITTER_MS) || 20 * 60 * 1000;
const IDLE_CHAT_ACTIVE_MS = Number(process.env.REM_IDLE_CHAT_ACTIVE_MS) || 6 * 60 * 60 * 1000;

function scheduleNextPing(person) {
  const step = PING_STEPS[person.pingsSinceHim];
  if (!step) {
    person.nextPingAfter = 0; // попытки исчерпаны, ждём его хода
    return;
  }
  const [minMin, maxMin] = step;
  person.nextPingAfter = Date.now() + (minMin + Math.random() * (maxMin - minMin)) * 60000;
}

// «Просто поболтать» раз в час: ставим время и слегка размазываем, чтобы у всех
// не совпадало на минуту и не выглядело кроном.
function scheduleIdleChat(person, now = Date.now()) {
  const jitter = (Math.random() * 2 - 1) * IDLE_CHAT_JITTER_MS;
  person.nextIdleChat = Math.max(now, now + IDLE_CHAT_EVERY_MS + jitter);
}

// Сборка промпта для одного хода. Вынесено отдельно, потому что нужно и на ответ,
// и на реплику по своей инициативе.
async function compose({ person, global, text, sendTurns, history, memPerson }) {
  // history — реплики именно текущего чата (в группе у каждого чата своя лента).
  // person.history — «основная» лента; на случай, если чат пришёл пустым.
  const thread = (history && history.length ? history : person.history).slice(-HISTORY_TURNS);
  const gap = mood.gapPhrase(person.lastSeen ? Date.now() - person.lastSeen : 0);
  // Пространство памяти: собеседник + чат. Один и тот же человек в разных
  // беседах — это разные контексты, и знания не должны перетекать между ними.
  const mem = memPerson || person.id;

  // «А что слышно про Мишу?» — если Миша ей знаком, достаём его память, а не
  // отвечаем в пустоту. Имя ищем только явное, по-настоящему знакомому.
  const other = text ? memory.findPersonByName({ text, exclude: mem }) : null;
  const otherFacts = other ? await memory.personFacts({ key: other.key, text, limit: 6 }) : '';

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
      refs: await memory.refs({ text }),
      gossip: text ? await memory.gossip({ text, person: mem }) : '',
      brief: await memory.brief(4, mem),
      // О ком речь и что о нём помнится. Подпись — чтобы не спутать с текущим.
      otherName: other ? other.name : '',
      otherFacts,
      examples: await memory.rag({ text, kind: 'пример', limit: 8 }),
      badExamples: await memory.rag({ text, kind: 'стоп', limit: 4 }),
    },
    recall: await memory.get({ history: thread, text, person: mem }),
    sendTurns,
  });
}

// Один ход: его реплика на входе, её сообщения на выходе.
//
// chat — идентификатор конкретного чата (личка '0', группа — её chat_id). У
// каждого чата своя лента и своё пространство памяти: в группе она помнит каждого
// человека отдельно, но не тянет в беседу личные признания из лички.
async function reply({ id, name = '', text, chat = '0', onEvent = () => {} }) {
  const person = people.load(id, name);
  const global = people.loadGlobal();
  const chatKey = String(chat);

  if (!person.chats[chatKey]) person.chats[chatKey] = [];
  const thread = person.chats[chatKey];
  // Память хранится отдельно на каждого человека в каждом чате: в группе «что
  // рассказал один» не должно всплывать в разговоре с другим.
  const memPerson = chatKey === '0' ? person.id : `${person.id}@${chatKey}`;

  thread.push({ role: 'user', content: text, ts: Date.now() });
  // Основную ленту дублируем, чтобы веб-история/проактивка «видели» разговор,
  // даже если он идёт в группе.
  person.history.push({ role: 'user', content: text, ts: Date.now() });
  person.patience = clamp(person.patience + mood.patienceDelta(text, thread), 0, 100);
  person.lastSeen = Date.now();
  person.pingsSinceHim = 0;
  people.save(person);

  const built = await compose({
    person,
    global,
    text,
    history: thread,
    memPerson,
    sendTurns: Math.max(8, Math.min(SEND_TURNS, HISTORY_TURNS)),
  });
  person.needBrief = false;
  person.sticky = built.sticky;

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

  const parsed = mood.parseState(raw.trim());
  const cosmetic = filter.stripCosmetic(parsed.clean);
  let text_ = cosmetic.text;
  let dMood = parsed.dMood;
  let dTrust = parsed.dTrust;
  let facts = parsed.facts;
  const problems = [...cosmetic.hits];
  let regenerated = false;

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
  person.history.push(answer);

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
      queue: queueLength(),
    },
  };
}

// Просто болтовня по своей инициативе: раз в примерно час она может сама
// написать в недавно активную ГРУППУ. В личку не лезет — там работает старый
// механизм maybePing (напоминание после молчания), и болтовня «от нечего делать»
// его только дублировала. Возвращает { segments, chat }, либо null.
async function maybeIdleChat({ id, name = '' }) {
  const global = people.loadGlobal();
  if (!global.proactive) return null;

  const person = people.load(id, name);

  // Только групповые чаты: у лички ключ '0', её пропускаем.
  const groupKeys = Object.keys(person.chats || {}).filter((k) => k !== '0');
  if (!groupKeys.length) return null;
  if (!person.history.some((m) => m.role === 'user')) return null; // он ни разу не писал
  if (!person.nextIdleChat) {
    // Первый раз после старта: отсчёт от последнего его сообщения, а не от
    // запуска сервера — иначе после каждого рестарта она бы сразу писала.
    person.nextIdleChat =
      (person.lastSeen || Date.now()) + IDLE_CHAT_EVERY_MS * 0.5 + Math.random() * IDLE_CHAT_JITTER_MS;
    people.save(person);
    return null;
  }
  if (Date.now() < person.nextIdleChat) return null;

  const hour = new Date().getHours();
  const awake = hour >= 12 || hour <= 5; // сова: с полудня до пяти утра
  if (!awake) return null;

  // Выбираем самую свежую ГРУППУ, где он недавно (последние часы) писал. В давно
  // забытые беседы просто так не влезаем, иначе выглядит как спам.
  let chatKey = null;
  let bestTs = 0;
  for (const key of groupKeys) {
    const thread = person.chats[key] || [];
    const lastM = [...thread].reverse().find((m) => m.role === 'user');
    const ts = lastM?.ts || 0;
    if (ts > bestTs) {
      bestTs = ts;
      chatKey = key;
    }
  }
  if (!chatKey || Date.now() - bestTs > IDLE_CHAT_ACTIVE_MS) {
    scheduleIdleChat(person); // проверим снова через час
    people.save(person);
    return null;
  }
  const thread = person.chats[chatKey];
  const mem = chatKey === '0' ? person.id : `${person.id}@${chatKey}`;
  const built = await compose({
    person,
    global,
    text: '',
    history: thread,
    memPerson: mem,
    sendTurns: Math.max(8, Math.min(SEND_TURNS, HISTORY_TURNS)),
  });
  const chatName = 'в этой группе';
  const nudge = {
    role: 'system',
    content:
      `Ты сама решила чиркнуть ${chatName} человеку, хотя он ничего не спрашивал. ` +
      'Одна короткая реплика от нечего делать: подколка, наблюдение, «у меня тут ' +
      'бытовое», вопрос ни о чём. Не здоровайся, не начинай разговор с нуля, не ' +
      'спрашивай, чем занят, если недавно спрашивала. Просто болтай как человек, ' +
      'которому скучно.',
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
    console.log(`[${person.id}] болтовня по своей инициативе не удалась: ${err.message}`);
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
    idle: true,
  };
  if (person.chats[chatKey]) person.chats[chatKey].push(answer);
  person.history.push(answer);
  person.everWrote = true;
  scheduleIdleChat(person);
  people.save(person);

  return { segments, chat: chatKey };
}

// Реплика по своей инициативе. Первой в незнакомый чат она не лезет никогда:
// пишет только тому, кто написал ей сам, и только если тот замолчал надолго.
async function maybePing({ id, name = '' }) {
  const global = people.loadGlobal();
  if (!global.proactive) return null;

  const person = people.load(id, name);
  const last = person.history[person.history.length - 1];
  if (!last) return null; // разговора ещё не было — молчим
  if (!person.history.some((m) => m.role === 'user')) return null; // он ни разу не писал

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

module.exports = { reply, maybePing, maybeIdleChat, queueLength };


