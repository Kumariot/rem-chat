// telegram.js — Telegram-клиент (MTProto, от имени живого аккаунта).
//
// Как это устроено: она ведёт себя как человек, а не как бот. В личке отвечает
// каждому, кто ей написал. В группах — только когда её позвали: по имени «Рэм»
// (или обращению «рэм», «rem», «@упоминание») либо реплаем на её сообщение. На
// каждую реплику в группе отвечает ответом на тот конкретный вопрос, к которому
// относится, — как это делает живой человек в беседе.
//
// Вход в аккаунт: node tg-login.js (код) или node tg-qr.js (QR из терминала).

const fs = require('fs');
const path = require('path');

const core = require('./core');
const people = require('./people');
const vision = require('./vision');

const { DATA_DIR } = require('./paths');
const SESSION_FILE = path.join(DATA_DIR, 'telegram.session');
// Белый список собеседников: REM_TG_ALLOW=123,456. Пусто — пускаем всех.
const ALLOW = String(process.env.REM_TG_ALLOW || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
// Частота «проверки связи» с теми, кто замолчал.
const PING_EVERY_MS = Number(process.env.REM_TG_PING_MS) || 5 * 60 * 1000;
// Какие имена считаем обращением к ней. Регистр не важен, смотрим по границам слов.
const TRIGGER_NAMES = String(process.env.REM_TG_NAMES || 'рэм,рэмм,rem')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
// Отвечать в группах без явного обращения (если хочется болтливее) — по умолчанию нет.
const GROUP_REPLY_ALL = process.env.REM_TG_GROUP_ALL === '1';
// Шанс вклиниться в случайное обычное сообщение в группе (без обращения к ней).
// 1 к 30 по умолчанию — редко, но заметно, как живой человек иногда вставляет слово.
const CHIME_CHANCE = Number(process.env.REM_TG_CHIME_1IN) || 30;
// Шанс распознать и прокомментировать картинку в группе (1 к 5 по умолчанию).
const VISION_1IN = Number(process.env.REM_TG_VISION_1IN) || 5;

function load() {
  try {
    // eslint-disable-next-line global-require
    return {
      TelegramClient: require('telegram').TelegramClient,
      Api: require('telegram').Api,
      StringSession: require('telegram/sessions').StringSession,
      NewMessage: require('telegram/events').NewMessage,
      Raw: require('telegram/events').Raw,
    };
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const senderIdOf = (message) =>
  message?.senderId ? String(message.senderId.value ?? message.senderId) : '';

// Позвали ли её в этом тексте: по имени или по упоминанию @username.
function addressed(text, me) {
  const lower = ` ${text.toLowerCase()} `;
  for (const name of TRIGGER_NAMES) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(^|[^\\p{L}\\p{N}_])${esc}([^\\p{L}\\p{N}_]|$)`, 'iu').test(lower)) return true;
  }
  const uname = (me?.username || '').toLowerCase();
  if (uname && lower.includes(`@${uname}`)) return true;
  return false;
}

// Команда «Рэм закон [ситуация]». Возвращает:
//   null — это не команда;
//   ''   — команда без ситуации (надо попросить описать);
//   текст — ситуация для разбора.
function detectLawCommand(text, me) {
  const t = String(text || '');
  if (!addressed(t, me)) return null;
  // «закон» (и формы: законы/закона/законе) в любом месте после обращения.
  const m = t.match(/(?:^|\s)(?:закон[а-я]*)(?:\s+([\s\S]+))?$/i);
  if (!m) return null;
  // Отрезаем имя/упоминание из начала уже разобранной ситуации.
  let situation = (m[1] || '').trim();
  situation = situation.replace(/^[:—\-,\s]+/, '');
  return situation;
}

// Похоже ли сообщение на мем/шутку/мемную картинку — повод иногда ответить только
// реакцией без слов. Смотрим по словам и по наличию картинки/стикера/гиф.
function isMemeLike({ text = '', media = '' }) {
  const t = String(text || '').toLowerCase();
  if (/мем|ржака|ржач|ахах|лол|орну|смешн|ха-ха|кек|пацталом|лмао|lol|рофл|мемасик|шитпост/.test(t)) {
    return true;
  }
  // Картинка/стикер/гиф без подписи — тоже часто мем.
  if (/\[(стикер|гифка|картинка)[^\]]*\]/.test(String(media || ''))) return true;
  return false;
}

// Подбор эмодзи-реакции по смыслу сообщения. Ставим не всегда — примерно в 60%
// случаев, чтобы это выглядело живо, а не автоматически. Возвращает эмодзи или ''.
function pickReaction({ text = '', media = '', visionDesc = '', force = false }) {
  if (!force && Math.random() > 0.6) return '';
  const t = `${text} ${visionDesc}`.toLowerCase();
  if (/мем|ржака|ржач|ахах|лол|орну|смешн|ха-ха|кек|пацталом/.test(t)) return '😂';
  if (/тачк|тачку|тачка|гелик|бмв|красив|огонь|круто|топ|бомба|огонь/.test(t)) return '🔥';
  if (/люблю|мило|мило|сладк|обним|скучаю|зая|котик|кошка/.test(t)) return '🖤';
  if (/туп|дур|иди\s|чмо|суч|даун|лох|бесишь|надоел/.test(t)) return '😏';
  if (/груст|плохо|устал|болит|обид|плачу|жаль|умер|помер/.test(t)) return '🥲';
  if (/кот|кошк|мяу|лапк|хвост|мур/.test(t)) return '🐾';
  if (media || visionDesc) return '👀';
  if (/\?\s*$/.test(text)) return '🤔';
  return '';
}

// Команда «Рэм итоги» / «Рэм сводка» — ручной запуск сводки за день.
function detectSummaryCommand(text, me) {
  const t = String(text || '');
  if (!addressed(t, me)) return false;
  return /(^|\s)(итог[а-я]*|сводк[а-я]*|статистик[а-я]*|рекап|summary)(\s|$|[.,!?])/i.test(t);
}

// Команда «Рэм режим токсика» / «Рэм режим токсика анулируй/выключи/стоп».
// Возвращает 'on' | 'off' | null.
function detectToxicCommand(text, me) {
  const t = String(text || '').toLowerCase();
  if (!addressed(t, me)) return null;
  if (!/режим\s+токсик|токсик.?режим|toxic\s*mode/.test(t)) return null;
  if (/анул|выключ|отключ|стоп|выкл|off|верни|обычн/.test(t)) return 'off';
  return 'on';
}

// Команда «Рэм рейтинг» — список участников и отношение к каждому.
function detectRatingCommand(text, me) {
  const t = String(text || '');
  if (!addressed(t, me)) return false;
  return /(^|\s)(рейтинг[а-я]*|топ\s*(отношени|симпатий)|ranking)(\s|$|[.,!?])/i.test(t);
}

// Упоминания вырезаем из текста: она и так понимает, что говорят с ней.
function cleanText(text) {
  return text
    .replace(/@\w+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Модель картинки не видит, но по типу медиа можно живо среагировать — так же,
// как человек вставляет «ахах, что это за смайлик» и «удачной гифки у тебя нет».
// Возвращает описание (подставляется в реплику) или '' для обычного текста.
function describeMedia(message) {
  const doc = message.document;
  const mediaName = (message.media && message.media.className) || '';

  if (message.sticker || (doc && doc.mimeType === 'application/x-tgsticker')) {
    const emoji = message.sticker ? stickerEmoji(message.sticker) : '';
    return emoji ? `[стикер ${emoji}]` : '[стикер]';
  }
  if (message.gif) return '[гифка]';
  if (message.voice || message.audio) return '[голосовое]';
  if (message.videoNote) return '[кружочек]';
  if (message.video) return '[видео]';
  if (message.photo || mediaName === 'MessageMediaPhoto') return '[фото]';
  if (doc && (doc.mimeType || '').startsWith('image/')) return '[картинка]';
  if (doc) return '[файл]';
  if (mediaName === 'MessageMediaGeo' || mediaName === 'MessageMediaGeoLive') return '[геолокация]';
  if (mediaName === 'MessageMediaContact') return '[контакт]';
  if (mediaName === 'MessageMediaPoll') return '[опрос]';
  if (/MessageMediaDocument/i.test(mediaName)) return '[файл]';
  return '';
}

// Встроенный эмодзи стикера: он чаще самой картинки и попадает в память реплики.
function stickerEmoji(sticker) {
  try {
    const attr = (sticker.attributes || []).find(
      (a) => a.className === 'DocumentAttributeSticker' || a.emoji
    );
    if (attr && attr.emoji) return attr.emoji;
    if (attr && typeof attr.alt === 'string' && /\p{Extended_Pictographic}/u.test(attr.alt)) {
      return attr.alt;
    }
  } catch {
    /* не критично */
  }
  return '';
}

async function start() {
  const lib = load();
  if (!lib) {
    console.log('Telegram: библиотека не установлена. Выполни: npm install');
    return null;
  }
  if (!fs.existsSync(SESSION_FILE)) {
    console.log('Telegram: нет файла сессии. Выполни: node tg-login.js');
    return null;
  }

  const apiId = Number(process.env.TG_API_ID);
  const apiHash = process.env.TG_API_HASH;
  if (!apiId || !apiHash) {
    console.log('Telegram: нет ключей TG_API_ID и TG_API_HASH.');
    return null;
  }

  const { TelegramClient, Api, StringSession, NewMessage, Raw } = lib;
  const client = new TelegramClient(
    new StringSession(fs.readFileSync(SESSION_FILE, 'utf8').trim()),
    apiId,
    apiHash,
    { connectionRetries: 5, autoReconnect: true, useWSS: false }
  );
  client.setLogLevel('error');

  await client.connect();
  const me = await client.getMe();
  console.log(`Telegram: подключён аккаунт @${me.username || me.firstName} (${me.id}).`);
  console.log(`Telegram: в группах отзывается на имена: ${TRIGGER_NAMES.join(', ')}.`);

  // «Ждём продолжения»: если человека вызвали и она ему ответила, то его следующее
  // сообщение в том же чате в течение FOLLOWUP_MS она тоже подхватит — даже без
  // «Рэм» в тексте и без реплая. Ключ — «chat|senderId».
  const followUp = new Map(); // key -> until (ms)
  const FOLLOWUP_MS = Number(process.env.REM_TG_FOLLOWUP_MS) || 30000;
  const markFollowUp = (chat, sender) => followUp.set(`${chat}|${sender}`, Date.now() + FOLLOWUP_MS);
  const hasFollowUp = (chat, sender, now = Date.now()) => {
    const until = followUp.get(`${chat}|${sender}`);
    return Boolean(until) && now < until;
  };
  // Пока человек продолжает писать в открытом окне — продлеваем его, чтобы
  // связный диалог не обрывался на середине.
  const extendFollowUp = (chat, sender) => {
    if (hasFollowUp(chat, sender)) markFollowUp(chat, sender);
  };

  const typing = async (peer, on) => {
    try {
      await client.invoke(
        new Api.messages.SetTyping({
          peer,
          action: on ? new Api.SendMessageTypingAction() : new Api.SendMessageCancelAction(),
        })
      );
    } catch {
      /* не критично */
    }
  };

  // Поставить эмодзи-реакцию на сообщение. Тихий инструмент: если Telegram не
  // принял (старый аккаунт, нет прав) — просто пропускаем, текст всё равно ушёл.
  const reactTo = async (peer, msgId, emoji) => {
    if (!emoji) return;
    try {
      await client.invoke(
        new Api.messages.SendReaction({
          peer,
          msgId,
          reaction: [new Api.ReactionEmoji({ emoticon: emoji })],
        })
      );
    } catch (err) {
      console.log(`реакция не встала: ${err.message}`);
    }
  };

  // Отправляет ответ. В группе — ответом (реплаем) на исходное сообщение, если оно
  // есть; в личке — обычной серией сообщений.
  async function deliver(peer, segments, replyTo) {
    const parts = (segments || []).filter((s) => s && s.text && s.text.trim());
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      await typing(peer, true);
      await sleep(seg.delay);
      const opts = replyTo && i === 0 ? { replyTo } : undefined;
      await client.sendMessage(peer, { message: seg.text, ...(opts || {}) });
    }
    if (parts.length) await typing(peer, false);
  }

  client.addEventHandler(async (event) => {
    const message = event.message;
    if (!message || message.out) return;

    const sender = senderIdOf(message);
    if (!sender) return; // служебные сообщения и посты без автора
    if (ALLOW.length && !ALLOW.includes(sender)) return;

    const rawText = String(message.message || '').trim();
    const media = describeMedia(message);
    if (!rawText && !media) return; // что-то совсем не распознаваемое — молчим

    const isPrivate = Boolean(message.isPrivate);
    // Всё, что не личка и не широковещательный канал, — групповой чат. Определяем
    // по факту: у мегагруппы message.isGroup бывает undefined, а peerId — PeerChannel.
    const peerType = message.peerId?.className || '';
    const isBroadcastChannel = message.isChannel === true && message.isGroup === false;
    const isGroup = !isPrivate && !isBroadcastChannel;
    console.log(
      `[peer]${isPrivate ? ' dm' : ' grp'} type=${peerType || '?'} isGroup=${message.isGroup} ` +
        `isChannel=${message.isChannel} chat=${message.chatId}`
    );

    // Режим токсика: включение/выключение для ТЕКУЩЕГО чата (группа или личка).
    const chatKey0 = isGroup ? String(message.chatId) : '0';
    const toxicCmd = detectToxicCommand(rawText, me);
    if (toxicCmd) {
      const peer = await message.getInputChat();
      try {
        await client.markAsRead(peer);
      } catch {
        /* не критично */
      }
      if (toxicCmd === 'on') {
        people.setToxic(chatKey0, true);
        console.log(`[toxic] ${sender}: режим токсика ВКЛ (chat ${chatKey0})`);
        await deliver(peer, [{ text: 'режим токсика врублен. ну держись, солнце 😈', delay: 0 }]);
      } else {
        people.setToxic(chatKey0, false);
        console.log(`[toxic] ${sender}: режим токсика ВЫКЛ (chat ${chatKey0})`);
        // После отключения токсичная ветка памяти не трогается: обычные отношения
        // возвращаются как были, словно этого не было.
        await deliver(peer, [{ text: 'всё, вырубила. я снова милая, ничего не помню 🐾', delay: 0 }]);
      }
      return;
    }

    // В группе отвечает по обращению/реплаю, а иногда — с малой вероятностью
    // просто на обычное сообщение (1 к CHIME_CHANCE), как живой участник беседы.
    let triggered = false;
    let replyTo;
    let chimed = false;
    // Куда в итоге пойдёт текст: описание картинки, распознанной через vision.
    let visionDesc = '';
    // На что человек ответил реплаем: текст оригинала и кто его написал.
    let repliedText = '';
    let repliedName = '';
    // Хвост разговора: её только что вызвали и ответили — он продолжает в 5 сек?
    let followSubmitted = false;
    // Её позвали (по имени/реплаю) — после ответа откроем 5-сек окно продолжения.
    let pendingCall = false;
    if (isGroup) {
      const chatId = String(message.chatId);
      const continueTalk = hasFollowUp(chatId, `tg-${sender}`);
      const replyingToMe = await isReplyToMe(message, me, client);
      const named = addressed(rawText, me);
      followSubmitted = continueTalk && !named && !replyingToMe;
      if (followSubmitted) console.log(`[followup] ${sender}: продолжение после ответа`);
      // Окно НЕ закрываем сразу: пока он пишет в нём — продлеваем (см. ниже, после
      // ответа). Так связный разговор не обрывается на полуслове.

      // Тихое «прочитала и отреагировала»: если её не зовут и она не собирается
      // отвечать словами, иногда (на любой месседж ~1/15, на мем ~1/10) просто
      // ставит эмодзи-реакцию и молчит. Так она «живая в чате», без спама текстом.
      const willAnswer = named || replyingToMe || followSubmitted || GROUP_REPLY_ALL;
      if (!willAnswer) {
        const meme = isMemeLike({ text: rawText, media });
        const chance = meme ? 1 / 10 : 1 / 15;
        if (Math.random() < chance) {
          // Для мема эмодзи подберём всегда (запасной 😂); для обычного текста —
          // только если смысл явно подсказывает смайл, иначе не лепим что попало.
          const emoji = pickReaction({ text: rawText, media, force: true }) || (meme ? '😂' : '');
          if (emoji) {
            const peer = await message.getInputChat();
            console.log(`[quiet-react] ${sender}: ${emoji}${meme ? ' (мем)' : ''}`);
            try {
              await client.markAsRead(peer);
            } catch {
              /* не критично */
            }
            await reactTo(peer, message.id, emoji);
            return;
          }
        }
      }

      // Команда «Рэм закон [ситуация]»: разбор по правилам сервера. Не RP-ответ
      // в обычном смысле — читает правила и выносит мнение, кто прав.
      const law = detectLawCommand(rawText, me);
      if (law !== null) {
        const author = await message.getSender();
        const name = [author?.firstName, author?.lastName].filter(Boolean).join(' ');
        const peer = await message.getInputChat();
        console.log(`[law] ${sender}: ситуация="${law.slice(0, 60)}"`);
        try {
          await client.markAsRead(peer);
        } catch {
          /* не критично */
        }
        try {
          await typing(peer, true);
          const { segments } = await core.lawVerdict({ situation: law, chat: chatId });
          await deliver(peer, segments, message.id);
        } catch (err) {
          await typing(peer, false);
          console.log(`[law] разбор не удался: ${err.message}`);
        }
        return;
      }

      // Команда «Рэм итоги» / «Рэм сводка» — собрать вечернюю сводку сейчас.
      if (detectSummaryCommand(rawText, me)) {
        const peer = await message.getInputChat();
        console.log(`[daily] ${sender}: ручной запрос сводки`);
        try {
          await client.markAsRead(peer);
        } catch {
          /* не критично */
        }
        try {
          await typing(peer, true);
          const out = await core.dailySummary({ chat: chatId, force: true });
          if (out) await deliver(peer, out.segments, message.id);
          else await deliver(peer, [{ text: 'за день маловато движа для сводки, давайте пообщаемся', delay: 0 }]);
        } catch (err) {
          await typing(peer, false);
          console.log(`[daily] сводка не удалась: ${err.message}`);
        }
        return;
      }

      // Команда «Рэм рейтинг» — список участников и отношение к каждому.
      if (detectRatingCommand(rawText, me)) {
        const peer = await message.getInputChat();
        console.log(`[rating] ${sender}: запрос рейтинга`);
        try {
          await client.markAsRead(peer);
        } catch {
          /* не критично */
        }
        try {
          await typing(peer, true);
          const out = core.groupRating({ chat: chatId });
          await deliver(peer, out.segments, message.id);
        } catch (err) {
          await typing(peer, false);
          console.log(`[rating] рейтинг не удался: ${err.message}`);
        }
        return;
      }

      // Есть ли картинка в самом сообщении.
      const isImageMsg = (m) =>
        Boolean(m) &&
        (Boolean(m.photo) ||
          Boolean(m.sticker) ||
          Boolean(m.gif) ||
          (m.document && /^image\//.test(m.document.mimeType || '')));

      // 1) Само сообщение — картинка: распознаём с шансом 1 к VISION_1IN.
      // 2) ИЛИ на картинку ответили И позвали «Рэм» — тогда распознаём всегда
      //    (её прямо просят посмотреть), даже на текстовом реплае.
      const selfImage = isImageMsg(message);
      const targetImage = selfImage ? message : null;
      const called = named || replyingToMe || GROUP_REPLY_ALL;

      // Если это реплай на чужое сообщение — вытаскиваем оригинал, чтобы понимать,
      // НА ЧТО человек отвечает. Это нужно всегда, когда её позвали: иначе она не
      // видит контекст реплая. Если оригинал — картинка, ещё и распознаём её.
      let repliedOriginal = null;
      if (message.replyTo && !targetImage) {
        repliedOriginal = await resolveReplyTarget(message, isImageMsg);
      }

      if (targetImage) {
        const luck = Math.random() < 1 / VISION_1IN;
        console.log(`[vision] self image, roll=${luck ? 'hit' : 'miss'}`);
        if (luck) visionDesc = await describeMediaImage(client, targetImage, vision);
      } else if (repliedOriginal) {
        const orig = repliedOriginal.message;
        // Текст оригинала — чтобы знать, на что ответили.
        if (repliedOriginal.isImage) {
          if (called) {
            console.log('[vision] replied image + addressed, recognizing');
            visionDesc = await describeMediaImage(client, orig, vision);
            repliedText = orig.message ? cleanText(String(orig.message)) : '';
          }
        } else {
          repliedText = cleanText(String(orig.message || '')).slice(0, 400);
        }
        repliedName = repliedOriginal.name || '';
      } else if (message.replyTo) {
        console.log(`[vision] reply but no original (named=${named} replyToMe=${replyingToMe})`);
      }

      const chime = !replyingToMe && !named && Math.random() < 1 / CHIME_CHANCE;
      triggered =
        replyingToMe || named || GROUP_REPLY_ALL || chime || Boolean(visionDesc) || followSubmitted;
      chimed = (chime || Boolean(visionDesc)) && !GROUP_REPLY_ALL;
      // Запомним, что её вызвали: если он допишет в 5 сек — подхватим.
      if (replyingToMe || named) pendingCall = true;
      console.log(
        `[group ${message.chatId}] ${sender}: reply=${Boolean(message.replyTo)} ` +
          `replyToMe=${replyingToMe} addressed=${named} follow=${followSubmitted} chime=${chime} ` +
          `selfImg=${selfImage} replied=${repliedOriginal ? 'да' : '-'} ` +
          `vision=${visionDesc ? 'да' : '-'} -> ${triggered ? 'ANSWER' : 'skip'}`
      );
      if (!triggered) return; // просто болталка в беседе — молчим
      replyTo = message.id;
    } else if (!isPrivate) {
      return; // широковещательные каналы не слушаем
    }

    const caption = cleanText(rawText);
    // Если распознали картинку — в реплику идёт её описание (она реально «увидела»),
    // иначе обычный маркер медиа/подпись. При реплае на картинку добавь пометку, что
    // речь именно про ту картинку, на которую ответили.
    const mediaLabel = visionDesc ? `[картинка: ${visionDesc}]` : media;
    // Контекст реплая: на что человек ответил (текст оригинала, кто автор).
    const replyCtx = repliedText
      ? `[в ответ на${repliedName ? ` (${repliedName})` : ''}: ${repliedText.slice(0, 300)}]`
      : '';
    const text = [replyCtx, caption, mediaLabel].filter(Boolean).join(' ').trim();
    if (!text) return;

    const author = await message.getSender();
    const baseId = `tg-${sender}`;
    const id = isGroup ? `${baseId}-${message.chatId}/` : baseId;
    // Имя: если у человека есть алиас по username (латинский ник → русское имя),
    // зовём его по-человечески. Иначе — как подписан в Telegram.
    const nickname = [author?.firstName, author?.lastName].filter(Boolean).join(' ');
    const name = people.aliasFor(author?.username) || nickname;
    const peer = await message.getInputChat();

    // В группе запоминаем, кто что сказал, даже если к ней не обращались: без
    // этого «болтовня по истории чата» опиралась бы только на её же реплики.
    if (isGroup) {
      const who = name || String(sender);
      core.observeGroup({ chat: String(message.chatId), senderId: baseId, name: who, text });
      // Автоматически фиксируем «кто есть кто» в этой группе: id → имя. Так она
      // знает участников, даже если модель не выдала служебный тег.
      if (name) people.memberProfile({ chat: String(message.chatId), senderId: baseId, name });
    }

    console.log(`[${id}]${isGroup ? ' (группа)' : ''} ${name}: ${text.slice(0, 80)}`);

    try {
      await client.markAsRead(peer);
    } catch {
      /* не критично */
    }

    try {
      await typing(peer, true);
      // Помимо автора сообщения передаём чат: в личке он '0', в группе — id
      // беседы. Это даёт каждому человеку в каждом чате отдельную ленту и память.
      const chatKey = isGroup ? String(message.chatId) : '0';
      const { segments, meta } = await core.reply({ id: baseId, name, text, chat: chatKey, chimed });
      // Сначала реакция на исходное сообщение, потом текст. Модель ставит тег редко,
      // поэтому реакцию подбираем и сами по смыслу (и иногда случайно) — так они
      // реально появляются. Модельную реакцию уважаем, если она есть.
      if (isGroup) {
        const emoji = meta.reaction || pickReaction({ text: rawText, media, visionDesc });
        if (emoji) await reactTo(peer, message.id, emoji);
      }
      await deliver(peer, segments, replyTo);
      // Свой ответ тоже кладём в историю группы: иначе «болтовня по истории»
      // не увидит, что она уже говорила, и будет повторяться.
      if (isGroup && segments.length) {
        people.appendGroupAssistant({ chat: chatKey, text: segments.map((s) => s.text).join(' ') });
      }
      // Если её позвали и она ответила — открываем окно продолжения. Если же это
      // был уже ответ в рамках окна (followSubmitted) — продлеваем его: пока идёт
      // связный диалог, окно живёт и человек успевает писать.
      if (isGroup && (pendingCall || followSubmitted)) markFollowUp(chatKey, baseId);
      console.log(
        `[${id}] ответила ${segments.length} сообщ., промпт ${meta.promptChars}` +
          (meta.facts.length ? `, запомнила: ${meta.facts.join('; ')}` : '')
      );
    } catch (err) {
      await typing(peer, false);
      console.log(`[${id}] ответ не получен: ${err.message}`);
    }
  }, new NewMessage({}));

  // Служебные события: кого-то добавили или убрали. NewMessage их не ловит
  // (MessageService — не Message), поэтому берём сырые апдейты.
  client.addEventHandler(async (update) => {
    try {
      await handleServiceUpdate(update, client, me, Api);
    } catch (err) {
      console.log(`[service] ошибка обработки: ${err.message}`);
    }
  }, new Raw({ types: [Api.UpdateNewMessage, Api.UpdateNewChannelMessage] }));

  const tgPeer = (id) => client.getInputEntity(Number(id.slice(3)));

  // Раз в несколько минут: (а) иногда вклиниться в живую группу с репликой по
  // её истории, (б) в личке — напомнить о себе тем, кто замолчал. Каждый механизм
  // сам решает, уместно ли.
  setInterval(async () => {
    try {
      const out = await core.maybeIdleChat();
      if (out) {
        const peer = await client.getInputEntity(Number(out.chat));
        console.log(`[группа ${out.chat}] вклинилась в беседу`);
        await deliver(peer, out.segments);
      }
    } catch (err) {
      console.log(`[группы] не получилось вклиниться: ${err.message}`);
    }

    for (const p of people.list()) {
      if (!p.id.startsWith('tg-')) continue;
      try {
        const out = await core.maybePing({ id: p.id, name: p.name });
        if (!out) continue;
        const peer = await tgPeer(p.id);
        console.log(`[${p.id}] отправила напоминание`);
        await deliver(peer, out.segments);
      } catch (err) {
        console.log(`[${p.id}] не получилось отправить напоминание: ${err.message}`);
      }
    }
  }, PING_EVERY_MS);

  // Вечерняя сводка: раз в минуту проверяем — если уже 23:00 и для группы ещё не
  // постили сегодня, собираем статистику дня и отправляем. День отслеживается по
  // lastDailyAt на диске, так что дублей не будет даже после рестарта.
  // Час вечерней сводки — по ЧАСОВОМУ ПОЯСУ сервера (на Railway это UTC).
  // По умолчанию 18 (это 23:00 по МСК/UTC+5). Настраивается REM_DAILY_HOUR.
  const DAILY_HOUR = process.env.REM_DAILY_HOUR !== undefined ? Number(process.env.REM_DAILY_HOUR) : 18;
  // Все группы, о которых мы знаем (папка data/groups).
  const knownGroups = () => {
    try {
      return fs
        .readdirSync(path.join(DATA_DIR, 'groups'))
        .filter((f) => f.endsWith('.json'))
        .map((f) => f.replace(/\.json$/, ''));
    } catch {
      return [];
    }
  };
  setInterval(async () => {
    if (new Date().getHours() !== DAILY_HOUR) {
      return;
    }
    for (const chat of knownGroups()) {
      try {
        const out = await core.dailySummary({ chat });
        if (!out) continue;
        const peer = await client.getInputEntity(Number(chat));
        await deliver(peer, out.segments);
        console.log(`[группа ${chat}] отправила вечернюю сводку`);
      } catch (err) {
        console.log(`[daily ${chat}] не получилось: ${err.message}`);
      }
    }
  }, 60 * 1000);

  return client;
}

// Служебное сообщение о входе/выходе участника из группы. На добавление —
// шутливое приветствие, на исключение — саркастичная реакция. Реагирует только
// в группах (не в личке) и только на события с людьми (не миграции и прочее).
async function handleServiceUpdate(update, client, me, Api) {
  const message = update.message;
  if (!(message instanceof Api.MessageService)) return;
  if (message.out) return; // свои служебные пропускаем

  // Только групповые чаты.
  const peerType = message.peerId?.className || '';
  if (peerType !== 'PeerChannel' && peerType !== 'PeerChat') return;

  const action = message.action;
  if (!action) return;

  const chatId = String(message.chatId ?? (message.peerId?.channelId ?? message.peerId?.chatId));
  const peer = message.peerId;
  const inputPeer = await message.getInputChat();

  // Узнать имена участников из действия.
  const nameOf = async (userId) => {
    try {
      const u = await client.getEntity(userId);
      const n = [u?.firstName, u?.lastName].filter(Boolean).join(' ') || u?.username;
      return n || 'кто-то';
    } catch {
      return 'кто-то';
    }
  };

  let kind = null;
  let names = [];
  if (action.className === 'MessageActionChatAddUser') {
    kind = 'add';
    for (const uid of action.users || []) names.push(await nameOf(uid));
  } else if (action.className === 'MessageActionChatJoinedByLink') {
    kind = 'add';
    names.push(await nameOf(action.inviterId));
  } else if (action.className === 'MessageActionChatDeleteUser') {
    kind = 'remove';
    names.push(await nameOf(action.userId));
  } else {
    return;
  }
  if (!names.length) return;

  const who = names.join(', ');
  console.log(`[service] ${kind} ${who} в чате ${chatId}`);

  try {
    const { segments } = await core.reactToMembership({ kind, who, chat: chatId });
    // Отправляем в группу; реплай на служебное сообщение часто не даёт Telegram,
    // поэтому шлём обычным сообщением.
    for (const seg of segments) {
      await client.sendMessage(inputPeer, { message: seg.text });
    }
    if (kind === 'add' || kind === 'remove') {
      people.appendGroupAssistant({ chat: chatId, text: segments.map((s) => s.text).join(' ') });
    }
  } catch (err) {
    console.log(`[service] не удалось отреагировать: ${err.message}`);
  }
}

// Оригинал, на который человек ответил реплаем. Возвращает { message, isImage,
// name } или null. Нужно, чтобы она видела, ЧТО было в сообщении-цели: текст,
// картинку, кто автор. isImage — предикат «это картинка».
async function resolveReplyTarget(message, isImage) {
  if (!message.replyTo) return null;
  const nameOf = async (m) => {
    try {
      const s = await m.getSender?.();
      return [s?.firstName, s?.lastName].filter(Boolean).join(' ') || s?.username || '';
    } catch {
      return '';
    }
  };
  const build = async (orig) =>
    orig ? { message: orig, isImage: isImage(orig), name: await nameOf(orig) } : null;

  // 1) Встроенный способ — умеет и группы/каналы (InputMessageReplyTo).
  try {
    const orig = await message.getReplyMessage();
    console.log(
      `[reply] getReplyMessage => ${orig ? orig.className : 'none'} ` +
        `photo=${Boolean(orig?.photo)} media=${orig?.media?.className || '-'} ` +
        `text=${JSON.stringify(String(orig?.message || '').slice(0, 30))}`
    );
    if (orig) return build(orig);
  } catch (err) {
    console.log(`[reply] getReplyMessage err: ${err.message}`);
  }
  // 2) Запасной путь — достать по id среди последних сообщений чата.
  const replyId = Number(message.replyTo.replyToMsgId);
  if (replyId) {
    try {
      const peer = await message.getInputChat();
      const list = await client_getMessagesByPeer(message, peer);
      const orig = list.find((m) => Number(m.id) === replyId);
      if (orig) return build(orig);
    } catch (err) {
      console.log(`[reply] by-id err: ${err.message}`);
    }
  }
  return null;
}

// Достаём сообщения чата через клиент, привязанный к сообщению (message._client).
async function client_getMessagesByPeer(message, peer) {
  const cl = message._client || message.client;
  if (!cl) return [];
  return cl.getMessages(peer, { limit: 40 });
}

// Скачать картинку из сообщения и описать через DeepSeek Vision. Возвращает
// строку-описание или ''. Ошибки глушим — просто не будет комментария.
async function describeMediaImage(client, msg, visionMod) {
  try {
    const buf = await client.downloadMedia(msg, {});
    console.log(`[vision] download => ${buf && buf.length ? buf.length + ' bytes' : 'empty'}`);
    if (!buf || !buf.length) return '';
    const mime =
      msg.document?.mimeType || (msg.sticker ? 'image/png' : 'image/jpeg');
    // Vision лучше жуёт png/jpeg; webp/gif перекодировать не умеем — отдаём как есть.
    const desc = await visionMod.describeImage(buf, mime);
    console.log(`[vision] describe mime=${mime} => ${desc ? desc.length + ' chars' : 'EMPTY'}`);
    return desc;
  } catch (err) {
    console.log(`[vision] не смогла скачать/распознать: ${err.message}`);
    return '';
  }
}

// Реплай на её собственное сообщение — тоже сигнал, что обращаются к ней.
// Проверяем по самому replyTo (надёжнее, чем тянуть оригинал запросом): либо
// реплай от неё же, либо — когда Telegram не отдал автора — оригинал есть в
// последних её сообщениях в этом чате.
async function isReplyToMe(message, me, client) {
  const replyTo = message.replyTo;
  if (!replyTo) return false;

  // replyToUserId присутствует, если Telegram запомнил автора оригинала.
  if (replyTo.replyToUserId) return String(replyTo.replyToUserId) === String(me.id);
  if (replyTo.replyToSID) return String(replyTo.replyToSID) === String(me.id);

  // Тянем оригинал через встроенный getReplyMessage — он умеет и группы/каналы
  // (использует InputMessageReplyTo), а не только ids.
  const isMine = (m) => {
    if (!m) return false;
    if (m.out === true) return true;
    const from = m.senderId ? String(m.senderId.value ?? m.senderId) : '';
    if (from) return from === String(me.id);
    const fid = m.fromId?.userId ?? m.fromId?.channelId ?? m.fromId?.chatId;
    return fid ? String(fid) === String(me.id) : false;
  };
  try {
    const orig = await message.getReplyMessage();
    console.log(
      `[reply-probe] orig=${orig ? orig.className : 'none'} ` +
        `out=${orig?.out} sender=${orig?.senderId ? String(orig.senderId.value ?? orig.senderId) : '-'} ` +
        `from=${orig?.fromId ? orig.fromId.className : '-'} => mine=${isMine(orig)}`
    );
    if (isMine(orig)) return true;
    if (orig) return false; // оригинал есть, но он не её — реплай на чужое
  } catch (err) {
    console.log(`[reply-probe] getReplyMessage err: ${err.message}`);
  }
  // Резерв по id среди недавних.
  const replyId = Number(replyTo.replyToMsgId);
  if (!replyId) return false;
  try {
    const peer = await message.getInputChat();
    const recent = await client.getMessages(peer, { limit: 80 });
    return recent.some((m) => Number(m.id) === replyId && isMine(m));
  } catch {
    return false;
  }
}

module.exports = { start };


