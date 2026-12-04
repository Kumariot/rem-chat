// tg-login.js — одноразовый вход в Telegram.
//
// Сохраняет строку сессии в data/telegram.session, после чего сервер поднимает
// переписку сам и логиниться повторно не нужно.
//
// Номер лучше передавать аргументом: в некоторых терминалах и запусках из редактора
// ввод с клавиатуры до скрипта не доходит, и он молча ждёт, ничего не запросив —
// именно поэтому код тогда никуда не приходит.
//
//   node tg-login.js +79991234567
//   Если код не приходит — на запрос кода нажми Enter, и он попросит другой канал.
//
// Ключи api_id и api_hash берутся из .env рядом с проектом.

const fs = require('fs');
const path = require('path');
const readline = require('readline');

const { DATA_DIR } = require('./paths');
const SESSION_FILE = path.join(DATA_DIR, 'telegram.session');


const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((resolve) => rl.question(q, (a) => resolve(a.trim())));

(async function main() {
  require('./env').load();

  const apiId = Number(process.env.TG_API_ID);
  const apiHash = process.env.TG_API_HASH;
  if (!apiId || !apiHash) {
    console.log('Нет TG_API_ID и TG_API_HASH. Возьми их на my.telegram.org и положи в .env');
    process.exit(1);
  }

  let lib;
  try {
    lib = {
      TelegramClient: require('telegram').TelegramClient,
      Api: require('telegram').Api,
      StringSession: require('telegram/sessions').StringSession,
    };
  } catch {
    console.log('Библиотека не установлена. Выполни: npm install');
    process.exit(1);
  }
  const { TelegramClient, Api, StringSession } = lib;

  let phone = process.argv.find((a) => /^\+\d{7,15}$/.test(a));
  if (!phone) phone = await ask('Телефон в формате +79991234567: ');
  if (!/^\+\d{7,15}$/.test(phone)) {
    console.log('Номер должен быть с плюсом и без пробелов, например +79991234567');
    process.exit(1);
  }

  const client = new TelegramClient(new StringSession(''), apiId, apiHash, {
    // Рукопожатие MTProto иногда падает с «invalid new nonce hash» — это сбой
    // установки ключа, а не отказ сервера. Лечится повтором, поэтому попыток много.
    connectionRetries: 8,
    useWSS: false,
    timeout: 20,
  });
  client.setLogLevel('error');

  console.log('Соединяюсь с Telegram…');
  await client.connect();
  // Проверяем канал до запроса кода: иначе на битом соединении сожжём попытку и
  // получим флуд-ожидание вместо кода.
  const dc = await client.invoke(new Api.help.GetNearestDc());
  console.log(`Связь есть, дата-центр ${dc.thisDc} (${dc.country}).`);

  console.log(`Прошу код для ${phone}…`);
  let sent;
  try {
    // forceSMS на первом запросе Telegram отклоняет: сначала он обязан предложить
    // свой канал, и только повторный запрос можно направить в SMS. Поэтому здесь
    // всегда обычный запрос, а SMS — через resend ниже.
    sent = await client.sendCode({ apiId, apiHash }, phone);
  } catch (err) {
    const msg = err.errorMessage || err.message || '';
    if (/FLOOD_WAIT_(\d+)/.test(msg)) {
      const sec = Number(msg.match(/FLOOD_WAIT_(\d+)/)[1]);
      console.log(`Telegram просит подождать ${Math.ceil(sec / 60)} мин: слишком много попыток входа.`);
    } else if (msg.includes('PHONE_NUMBER_INVALID')) {
      console.log('Telegram не знает такого номера. Проверь код страны и цифры.');
    } else if (msg.includes('PHONE_NUMBER_BANNED')) {
      console.log('Номер заблокирован в Telegram. С ним ничего не сделать, нужен другой.');
    } else {
      console.log(`Не удалось запросить код: ${msg}`);
    }
    process.exit(1);
  }

  // Куда именно Telegram отправил код и куда отправит при повторе. Названия классов
  // читаемые: SentCodeTypeApp, SentCodeTypeSms, SentCodeTypeCall.
  const channel = (t) => String(t?.className || t?.constructor?.name || '—');
  console.log(`Канал: ${channel(sent.type)}, при повторе: ${channel(sent.nextType)}`);
  console.log(
    sent.isCodeViaApp
      ? 'Код ушёл в приложение — смотри чат «Telegram» с галочкой.'
      : 'Код ушёл по SMS.'
  );
  console.log('Если кода нет — нажми Enter с пустым полем, попрошу переслать другим каналом.');

  let phoneCodeHash = sent.phoneCodeHash;
  let code = '';
  for (let attempt = 1; attempt <= 4; attempt++) {
    code = await ask('Код (Enter — переслать другим каналом): ');
    if (code) break;
    try {
      const again = await client.invoke(
        new Api.auth.ResendCode({ phoneNumber: phone, phoneCodeHash })
      );
      phoneCodeHash = again.phoneCodeHash || phoneCodeHash;
      console.log(`Переслал. Канал: ${channel(again.type)}, при повторе: ${channel(again.nextType)}`);
    } catch (err) {
      const msg = err.errorMessage || err.message || '';
      if (msg.includes('SEND_CODE_UNAVAILABLE')) {
        console.log('Telegram считает, что код уже отправлен, и другой канал не даёт.');
        console.log('Подожди 10-15 минут, чтобы старый код истёк, и запусти скрипт заново.');
      } else if (/FLOOD_WAIT_(\d+)/.test(msg)) {
        const sec = Number(msg.match(/FLOOD_WAIT_(\d+)/)[1]);
        console.log(`Флуд-ожидание ${Math.ceil(sec / 60)} мин.`);
      } else {
        console.log(`Переслать не удалось: ${msg}`);
      }
    }
  }
  if (!code) {
    console.log('Кода нет, выхожу.');
    process.exit(1);
  }

  try {
    await client.invoke(new Api.auth.SignIn({ phoneNumber: phone, phoneCodeHash, phoneCode: code }));
  } catch (err) {
    const msg = err.errorMessage || err.message || '';
    if (msg.includes('SESSION_PASSWORD_NEEDED')) {
      // Включена двухфакторка: код принят, нужен ещё пароль.
      const password = await ask('Пароль двухфакторки: ');
      await client.signInWithPassword(
        { apiId, apiHash },
        { password: () => Promise.resolve(password), onError: (e) => console.log(`Ошибка: ${e.message}`) }
      );
    } else if (msg.includes('PHONE_NUMBER_UNOCCUPIED')) {
      // На номере ещё нет аккаунта — код верный, надо зарегистрироваться.
      // Это обычный случай, когда номер куплен специально под неё.
      console.log('\nНа этом номере аккаунта Telegram ещё нет — регистрирую новый.');
      const firstName = (await ask('Имя для аккаунта (Enter — Рэм): ')) || 'Рэм';
      const lastName = await ask('Фамилия (можно пусто): ');
      await client.invoke(
        new Api.auth.SignUp({
          phoneNumber: phone,
          phoneCodeHash: sent.phoneCodeHash,
          firstName,
          lastName: lastName || '',
        })
      );
      console.log('Аккаунт создан.');
    } else if (msg.includes('PHONE_CODE_INVALID')) {
      console.log('Код неверный. Запусти скрипт заново и введи свежий.');
      process.exit(1);
    } else if (msg.includes('PHONE_CODE_EXPIRED')) {
      console.log('Код устарел. Запусти скрипт заново.');
      process.exit(1);
    } else {
      console.log(`Войти не удалось: ${msg}`);
      process.exit(1);
    }
  }

  fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });
  fs.writeFileSync(SESSION_FILE, String(client.session.save()), 'utf8');

  const me = await client.getMe();
  console.log(`\nГотово. Вошли как @${me.username || me.firstName} (${me.id}).`);
  console.log(`Сессия сохранена: ${SESSION_FILE}`);
  console.log('Теперь запускай сервер обычным способом — переписка поднимется сама.');

  await client.disconnect();
  rl.close();
  process.exit(0);
})();

