// app.js — интерфейс переписки. Ванильный, без сборки.

const $ = (id) => document.getElementById(id);
const log = $('log');
const input = $('input');
const form = $('form');
const send = $('send');
const sub = $('sub');
const dot = $('dot');
const meta = $('meta');
const memoryInfo = $('memoryInfo');
const panel = $('panel');
const trust = $('trust');
const mood = $('mood');
const patience = $('patience');
const trustVal = $('trustVal');
const moodVal = $('moodVal');
const patienceVal = $('patienceVal');
const proactive = $('proactive');
const model = $('model');

let busy = false;

function scrollDown() {
  log.scrollTop = log.scrollHeight;
}

// textContent, а не innerHTML: её ответы — чужой текст, разметку в него не пускаем.
function bubble(cls, text) {
  const el = document.createElement('div');
  el.className = `msg ${cls}`;
  el.textContent = text;
  log.appendChild(el);
  scrollDown();
  return el;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Её сообщение с кнопкой «в голдсет»: один клик добавляет пару в эталонные
// примеры речи. Набирать их в живой переписке дешевле, чем выдумывать заранее.
function herBubble(text, userText) {
  const el = bubble('her', text);
  if (!userText) return el;

  const star = document.createElement('button');
  star.className = 'star';
  star.type = 'button';
  star.title = 'в эталонные примеры';
  star.textContent = '★';
  star.addEventListener('click', async () => {
    star.disabled = true;
    const res = await fetch('/api/goldset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: userText, rem: text }),
    });
    star.classList.add(res.ok ? 'saved' : 'failed');
  });
  el.appendChild(star);
  return el;
}

// Сообщения появляются по одному с паузой «набора» — так это выглядит в живой
// переписке. Стриминга по буквам нет намеренно: человек присылает готовый текст.
async function playSegments(segments, dots, userText) {
  for (let i = 0; i < segments.length; i++) {
    if (i > 0) {
      log.appendChild(dots);
      scrollDown();
    }
    await sleep(segments[i].delay);
    dots.remove();
    herBubble(segments[i].text, i === 0 ? userText : null);
  }
}

function typingBubble() {
  const el = document.createElement('div');
  el.className = 'msg her typing';
  el.append(document.createElement('i'), document.createElement('i'), document.createElement('i'));
  log.appendChild(el);
  scrollDown();
  return el;
}

function showState(s) {
  trust.value = s.trust;
  mood.value = s.mood;
  patience.value = s.patience;
  trustVal.textContent = s.trust;
  moodVal.textContent = s.mood;
  patienceVal.textContent = s.patience;
}

async function health() {
  try {
    const s = await fetch('/api/health').then((r) => r.json());
    dot.classList.toggle('on', !!s.connected);
    sub.textContent = s.connected ? 'онлайн' : 'нет связи — запусти FreeDeepseekAPI';
    showState(s);
    proactive.checked = s.proactive !== false;
    if (s.model) model.value = s.model;
    if (s.память) memoryInfo.textContent = `память: ${s.память.facts} фактов (${s.память.backend})`;
  } catch {
    dot.classList.remove('on');
    sub.textContent = 'сервер не отвечает';
  }
}

// Она может написать первой. Опрашиваем сервер, пока страница открыта: решение
// принимает он, здесь только доставка.
async function pollIncoming() {
  if (busy) return;
  let data;
  try {
    data = await fetch('/api/incoming').then((r) => r.json());
  } catch {
    return;
  }
  if (!data.segments?.length || busy) return;

  busy = true;
  const dots = typingBubble();
  try {
    await playSegments(data.segments, dots, null);
  } finally {
    dots.remove();
    busy = false;
    health();
  }
}

async function pushState(patch) {
  const s = await fetch('/api/state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  }).then((r) => r.json());
  showState(s);
}

trust.addEventListener('input', () => (trustVal.textContent = trust.value));
trust.addEventListener('change', () => pushState({ trust: Number(trust.value) }));
mood.addEventListener('input', () => (moodVal.textContent = mood.value));
mood.addEventListener('change', () => pushState({ mood: Number(mood.value) }));
patience.addEventListener('input', () => (patienceVal.textContent = patience.value));
patience.addEventListener('change', () => pushState({ patience: Number(patience.value) }));
proactive.addEventListener('change', () => pushState({ proactive: proactive.checked }));
model.addEventListener('change', () => pushState({ model: model.value }));

$('panelBtn').addEventListener('click', () => (panel.hidden = !panel.hidden));

$('resetBtn').addEventListener('click', async () => {
  if (!confirm('Стереть переписку и начать знакомство заново?')) return;
  await fetch('/api/reset', { method: 'POST' });
  log.textContent = '';
  meta.textContent = '';
});

input.addEventListener('input', () => {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
});

input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    form.requestSubmit();
  }
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (!text || busy) return;

  input.value = '';
  input.style.height = 'auto';
  bubble('mine', text);

  busy = true;
  send.disabled = true;
  const dots = typingBubble();

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    if (!res.ok || !res.body) throw new Error(`сервер вернул ${res.status}`);

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });

      let sep;
      while ((sep = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, sep).trim();
        buf = buf.slice(sep + 2);
        if (!frame.startsWith('data:')) continue;

        let ev;
        try {
          ev = JSON.parse(frame.slice(5));
        } catch {
          continue;
        }

        if (ev.error) {
          dots.remove();
          bubble('err', ev.error);
        } else if (ev.waiting) {
          // Апстрим перегружен, сервер сам перезапросит. Собеседнику это видно
          // как обычная пауза: точки остаются, ошибки нет.
          sub.textContent = 'печатает…';
          meta.textContent = `апстрим молчит, попытка ${ev.attempt}, повтор через ${Math.round(ev.wait / 1000)}с`;
        } else if (ev.done) {
          const bits = [
            `промпт ${ev.promptChars} симв`,
            `примеров ${ev.examples}`,
            `блоков ${ev.blocks.length}`,
          ];
          if (ev.state) {
            showState(ev.state);
            bits.push(`настр ${ev.state.mood} · отнош ${ev.state.trust} · терп ${ev.state.patience}`);
          }
          if (!ev.reported) bits.push('состояние не пришло');
          if (ev.problems?.length) bits.push(`вычищено: ${ev.problems.join(', ')}`);
          if (ev.regenerated) bits.push('переписано');
          if (ev.facts?.length) bits.push(`запомнила: ${ev.facts.join('; ')}`);
          meta.textContent = bits.join(' · ');
          await playSegments(ev.segments, dots, text);
        }
      }
    }
  } catch (err) {
    bubble('err', err.message);
  } finally {
    dots.remove();
    busy = false;
    send.disabled = false;
    input.focus();
  }
});

(async function boot() {
  try {
    const r = await fetch('/api/history').then((res) => res.json());
    let lastUser = '';
    for (const m of r.history || []) {
      if (m.role === 'user') {
        lastUser = m.content;
        bubble('mine', m.content);
        continue;
      }
      const parts = m.segments?.length ? m.segments : [m.content];
      parts.forEach((p, i) => herBubble(p, i === 0 ? lastUser : null));
    }
  } catch {
    /* пустая история — норма */
  }
  await health();
  setInterval(health, 15000);
  setInterval(pollIncoming, 20000);
  input.focus();
})();

