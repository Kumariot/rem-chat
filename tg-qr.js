// tg-qr.js — вход в Telegram по QR-коду, без SMS и без кода из приложения.
//
// Способ, которым логинится Telegram Desktop: телефон сканирует QR, и сессия
// создаётся сама. Ни SMS, ни кода в чате не требуется вообще — а значит и вся
// возня с каналами доставки обходится стороной.
//
//   node tg-qr.js
//
// Дальше на телефоне: Настройки → Устройства → Подключить устройство,
// и наводишь камеру на QR в терминале. Если терминал мелкий, тот же QR
// открывается в браузере: http://localhost:8791
//
// Токен живёт около минуты и обновляется сам, пока скрипт запущен.

const fs = require('fs');
const http = require('http');
const path = require('path');

const { DATA_DIR } = require('./paths');
const SESSION_FILE = path.join(DATA_DIR, 'telegram.session');
const QR_PORT = Number(process.env.REM_QR_PORT) || 8791;


// Тот же QR отдаём страницей: в браузере он крупный, телефоном ловится с первого
// раза. Библиотека для рисования берётся с CDN, сам токен наружу не уходит.
function servePage(getUrl) {
  const server = http.createServer((req, res) => {
    if (req.url === '/token') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ url: getUrl() }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8">
<title>Вход в Telegram</title>
<style>
 body{background:#0e0f13;color:#e6e7ea;font:15px -apple-system,"Segoe UI",sans-serif;
      display:grid;place-items:center;height:100vh;margin:0;text-align:center}
 #qr{background:#fff;padding:16px;border-radius:12px;display:inline-block}
 p{color:#7d818c;max-width:32em;line-height:1.5}
 b{color:#8ab4ff}
</style></head><body><div>
<div id="qr">пусто</div>
<p>На телефоне: <b>Настройки → Устройства → Подключить устройство</b><br>и наведи камеру.
Код обновляется сам, страницу перезагружать не надо.</p>
</div>
<script src="https://cdn.jsdelivr.net/npm/qrcode@1.5.3/build/qrcode.min.js"></script>
<script>
let last='';
async function tick(){
  try{
    const {url}=await fetch('/token').then(r=>r.json());
    if(url && url!==last){
      last=url;
      const box=document.getElementById('qr');
      box.textContent='';
      const c=document.createElement('canvas');
      box.appendChild(c);
      await QRCode.toCanvas(c,url,{width:280,margin:1});
    }
  }catch{}
}
tick(); setInterval(tick,2000);
</script></body></html>`);
  });
  server.listen(QR_PORT, '127.0.0.1', () =>
    console.log(`Крупный QR в браузере: http://localhost:${QR_PORT}\n`)
  );
  return server;
}

(async function main() {
  require('./env').load();

  const apiId = Number(process.env.TG_API_ID);
  const apiHash = process.env.TG_API_HASH;
  if (!apiId || !apiHash) {
    console.log('Нет TG_API_ID и TG_API_HASH. Возьми их на my.telegram.org и положи в .env');
    process.exit(1);
  }

  let TelegramClient;
  let StringSession;
  let qrcode;
  try {
    TelegramClient = require('telegram').TelegramClient;
    StringSession = require('telegram/sessions').StringSession;
    qrcode = require('qrcode-terminal');
  } catch (err) {
    console.log(`Не хватает зависимости (${err.message}). Выполни: npm install`);
    process.exit(1);
  }

  const client = new TelegramClient(new StringSession(''), apiId, apiHash, {
    connectionRetries: 8,
    useWSS: false,
    timeout: 20,
  });
  client.setLogLevel('error');

  console.log('Соединяюсь с Telegram…');
  await client.connect();

  let currentUrl = '';
  const page = servePage(() => currentUrl);

  console.log('\nСканируй этот код телефоном:\n');

  try {
    await client.signInUserWithQrCode(
      { apiId, apiHash },
      {
        // Вызывается на каждый новый токен: минута жизни, потом обновление.
        qrCode: async ({ token }) => {
          currentUrl = `tg://login?token=${token.toString('base64url')}`;
          qrcode.setErrorLevel('L');
          qrcode.generate(currentUrl, { small: true });
          console.log('Ждём сканирования… (код обновится сам через минуту)\n');
        },
        password: async () =>
          new Promise((resolve) => {
            // Двухфакторка: после сканирования Telegram спросит пароль.
            const rl = require('readline').createInterface({
              input: process.stdin,
              output: process.stdout,
            });
            rl.question('Пароль двухфакторки: ', (a) => {
              rl.close();
              resolve(a.trim());
            });
          }),
        onError: (err) => {
          console.log(`Ошибка: ${err.errorMessage || err.message}`);
          return false; // не прерывать: пусть перевыпустит токен
        },
      }
    );
  } catch (err) {
    console.log(`Войти не удалось: ${err.errorMessage || err.message}`);
    page.close();
    process.exit(1);
  }

  fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });
  fs.writeFileSync(SESSION_FILE, String(client.session.save()), 'utf8');

  const me = await client.getMe();
  console.log(`\nГотово. Вошли как @${me.username || me.firstName} (${me.id}).`);
  console.log(`Сессия сохранена: ${SESSION_FILE}`);
  console.log('Теперь запускай сервер обычным способом — переписка поднимется сама.');

  page.close();
  await client.disconnect();
  process.exit(0);
})();

