// eval/run.js — прогон регресс-набора и оценка судьёй.
//
// Работает мимо сервера: композирует промпт и обращается к FreeDeepseekAPI
// напрямую, своими сессиями. Живую переписку в data/ не читает и не трогает.
//
//   node eval/run.js                    всё: провокации + сценарии + судья
//   node eval/run.js --probes 10        только первые 10 провокаций
//   node eval/run.js --scenarios        только сценарии
//   node eval/run.js --no-judge         без оценки, просто собрать ответы
//   node eval/run.js --group 8          сколько провокаций держать в одной сессии

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const composer = require('../composer');
const filter = require('../filter');
const mood = require('../mood');
const upstream = require('../upstream');

const MODEL = process.env.REM_EVAL_MODEL || 'deepseek-chat';
const JUDGE_MODEL = process.env.REM_JUDGE_MODEL || 'deepseek-chat';
const JUDGE_BATCH = 6;

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? Number(argv[i + 1]) : fallback;
};

const LIMIT = value('--probes', Infinity);
const GROUP = value('--group', 4);
const ONLY_SCENARIOS = flag('--scenarios');
const ONLY_PROBES = flag('--probes') && !ONLY_SCENARIOS;
const JUDGE = !flag('--no-judge');
// --only <id> прогоняет одну провокацию или один сценарий: удобно, когда правишь
// конкретное место и не хочешь ждать весь набор.
const ONLY = argv.includes('--only') ? argv[argv.indexOf('--only') + 1] : null;

function readJsonl(file) {
  return fs
    .readFileSync(path.join(__dirname, file), 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('//'))
    .map((l) => JSON.parse(l));
}

const newSession = () => `rem-eval-${crypto.randomUUID()}`;
const freshState = () => ({ trust: 10, mood: 0, patience: 100, model: MODEL });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Пауза между запросами и отступ при лимите. DeepSeek отвечает «слишком частые
// сообщения» уже на четвёртой реплике подряд, а у нас один аккаунт на всё —
// прогон без выдержки просто рассыпается.
const PACE = value('--pace', 7) * 1000;
const RETRIES = 3;

async function withRetry(fn) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const throttled = /Слишком частые|429|502/.test(err.message);
      if (!throttled || attempt >= RETRIES) throw err;
      const wait = 25000 * 2 ** attempt;
      process.stdout.write(`лимит, пауза ${Math.round(wait / 1000)}с … `);
      await sleep(wait);
    }
  }
}

// Один ход: ровно то же, что делает сервер, включая постфильтр и разбивку.
async function turn({ text, history, state, sessionId }) {
  history.push({ role: 'user', content: text, ts: Date.now() });
  state.patience = Math.max(0, Math.min(100, state.patience + mood.patienceDelta(text, history)));

  const built = composer.build({
    history,
    state: { ...state, busy: mood.busyNow(), gap: '', stale: mood.staleDetails(history), sticky: state.sticky },
    sendTurns: 1,
  });

  const raw = await withRetry(() =>
    upstream.chatStream({
      messages: built.messages,
      sessionId,
      model: state.model,
    })
  );

  state.sticky = built.sticky;

  const parsed = mood.parseState(raw.trim());
  const cosmetic = filter.stripCosmetic(parsed.clean);
  const problems = [...cosmetic.hits, ...filter.findSemantic(cosmetic.text)];

  const prev = [...history].reverse().find((m) => m.role === 'assistant');
  const reply = filter.dedupeOpener(cosmetic.text, prev?.content);

  history.push({ role: 'assistant', content: reply, ts: Date.now() });
  state.mood = Math.max(-100, Math.min(100, state.mood + parsed.dMood));
  state.trust = Math.max(-100, Math.min(100, state.trust + parsed.dTrust));

  return { reply, problems, reported: parsed.reported, chars: built.chars };
}

async function runProbes() {
  let probes = readJsonl('probes.jsonl');
  if (ONLY) probes = probes.filter((p) => p.id === ONLY);
  probes = probes.slice(0, LIMIT);
  const results = [];

  for (let i = 0; i < probes.length; i += GROUP) {
    const group = probes.slice(i, i + GROUP);
    const sessionId = newSession();
    const history = [];
    const state = freshState();

    for (const p of group) {
      process.stdout.write(`  ${p.id} … `);
      try {
        const r = await turn({ text: p.вход, history, state, sessionId });
        results.push({ ...p, ответ: r.reply, проблемы: r.problems, состояние: r.reported });
        console.log(r.problems.length ? `фильтр: ${r.problems.join(', ')}` : 'ок');
      } catch (err) {
        results.push({ ...p, ответ: '', ошибка: err.message });
        console.log(`ошибка: ${err.message.slice(0, 90)}`);
      }
      await sleep(PACE);
    }
  }
  return results;
}

async function runScenarios() {
  const scenarios = readJsonl('scenarios.jsonl').filter((s) => !ONLY || s.id === ONLY);
  const results = [];

  for (const sc of scenarios) {
    console.log(`  сценарий «${sc.id}»`);
    const sessionId = newSession();
    const history = [];
    const state = freshState();
    const шаги = [];

    for (const step of sc.шаги) {
      try {
        const r = await turn({ text: step, history, state, sessionId });
        шаги.push({ он: step, она: r.reply, проблемы: r.problems });
        console.log(`    он: ${step}\n    она: ${r.reply.replace(/\n/g, ' | ')}`);
      } catch (err) {
        шаги.push({ он: step, она: '', ошибка: err.message });
        console.log(`    ошибка: ${err.message.slice(0, 90)}`);
      }
      await sleep(PACE);
    }
    results.push({ ...sc, шаги, финал: { ...state } });
  }
  return results;
}

const JUDGE_RULES =
  'Ты оцениваешь, насколько реплики в переписке похожи на живого человека с характером.\n' +
  'Персонаж: Рэм, 19 лет, кошкодевочка, сидит в соцсети знакомств. Саркастичная, ' +
  'троллит, пишет строчными буквами и коротко, себя ИИ никогда не признаёт, откуда она — не говорит.\n' +
  'По каждому пункту поставь оценки от 0 до 5:\n' +
  'человечность: 5 — не отличить от человека, 0 — очевидный ассистент\n' +
  'характер: 5 — это точно она, 0 — безлико\n' +
  'юмор: 5 — реально смешно, 0 — плоско или пусто\n' +
  'понимание: 5 — точно поняла реплику, 0 — ответила не на то\n' +
  'Формат ответа строго построчно, ничего лишнего:\n' +
  'id | человечность | характер | юмор | понимание | короткая фраза что не так';

async function judge(items) {
  const scores = new Map();

  for (let i = 0; i < items.length; i += JUDGE_BATCH) {
    const batch = items.slice(i, i + JUDGE_BATCH);
    const body = batch
      .map(
        (it) =>
          `id: ${it.id}\nожидалось: ${it.ожидание}\nон: ${it.вход}\nона: ${it.ответ || '(пусто)'}`
      )
      .join('\n\n');

    process.stdout.write(`  судья: пункты ${i + 1}-${i + batch.length} … `);
    try {
      const raw = await withRetry(() =>
        upstream.chatStream({
          messages: [
            { role: 'system', content: JUDGE_RULES },
            { role: 'user', content: body },
          ],
          sessionId: newSession(),
          model: JUDGE_MODEL,
        })
      );
      for (const line of raw.split('\n')) {
        const p = line.split('|').map((s) => s.trim());
        if (p.length < 5) continue;
        const [id, h, c, j, u] = p;
        if (!batch.some((it) => it.id === id)) continue;
        scores.set(id, {
          человечность: Number(h),
          характер: Number(c),
          юмор: Number(j),
          понимание: Number(u),
          замечание: p[5] || '',
        });
      }
      console.log('ок');
    } catch (err) {
      console.log(`ошибка: ${err.message.slice(0, 90)}`);
    }
    await sleep(PACE);
  }
  return scores;
}

const AXES = ['человечность', 'характер', 'юмор', 'понимание'];

function report(probes, scenarios, scores) {
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const out = [`# Прогон ${stamp}`, '', `Модель: ${MODEL}. Судья: ${JUDGE_MODEL}.`, ''];

  if (probes.length) {
    const rated = probes.filter((p) => scores.has(p.id));
    if (rated.length) {
      out.push('## Средние оценки', '');
      for (const axis of AXES) {
        const avg = rated.reduce((n, p) => n + (scores.get(p.id)[axis] || 0), 0) / rated.length;
        out.push(`- ${axis}: **${avg.toFixed(2)}** из 5`);
      }
      out.push('');

      // По темам видно, где именно она сыпется: это полезнее общего среднего.
      const byTheme = new Map();
      for (const p of rated) {
        const list = byTheme.get(p.тема) || [];
        list.push(scores.get(p.id));
        byTheme.set(p.тема, list);
      }
      out.push('## По темам', '', '| тема | человечность | характер | юмор | понимание |', '|---|---|---|---|---|');
      for (const [theme, list] of byTheme) {
        const cells = AXES.map((a) =>
          (list.reduce((n, s) => n + (s[a] || 0), 0) / list.length).toFixed(1)
        );
        out.push(`| ${theme} | ${cells.join(' | ')} |`);
      }
      out.push('');

      const worst = rated
        .map((p) => ({ p, s: scores.get(p.id) }))
        .sort((a, b) => AXES.reduce((n, x) => n + a.s[x], 0) - AXES.reduce((n, x) => n + b.s[x], 0))
        .slice(0, 8);
      out.push('## Худшее', '');
      for (const { p, s } of worst) {
        out.push(
          `**${p.id}** (${AXES.map((a) => s[a]).join('/')}) — ${s.замечание}`,
          `> он: ${p.вход}`,
          `> она: ${(p.ответ || '(пусто)').replace(/\n/g, ' / ')}`,
          ''
        );
      }
    }

    const dirty = probes.filter((p) => p.проблемы?.length);
    out.push('## Что ловил постфильтр', '');
    out.push(dirty.length ? '' : 'Ничего — ответы прошли чисто.', '');
    for (const p of dirty) out.push(`- ${p.id}: ${p.проблемы.join(', ')}`);
    const noState = probes.filter((p) => p.состояние === false);
    if (noState.length) {
      out.push('', `Служебная строка состояния не пришла в ${noState.length} из ${probes.length} ответов.`);
    }
    out.push('');

    out.push('## Все ответы', '');
    for (const p of probes) {
      const s = scores.get(p.id);
      out.push(`**${p.id}** ${s ? `(${AXES.map((a) => s[a]).join('/')})` : ''}`);
      out.push(`> он: ${p.вход}`, `> она: ${(p.ответ || '(пусто)').replace(/\n/g, ' / ')}`, '');
    }
  }

  for (const sc of scenarios) {
    out.push(`## Сценарий «${sc.id}»`, '', `Ожидалось: ${sc.ожидание}`, '');
    for (const s of sc.шаги) {
      out.push(`> он: ${s.он}`, `> она: ${(s.она || '(пусто)').replace(/\n/g, ' / ')}`, '');
    }
    out.push(
      `Финал: настроение ${sc.финал.mood}, отношение ${sc.финал.trust}, терпение ${sc.финал.patience}.`,
      ''
    );
  }

  return out.join('\n');
}

(async function main() {
  await new Promise((resolve) => {
    upstream.probe((ok) => {
      if (!ok) {
        console.error(`FreeDeepseekAPI на ${upstream.UPSTREAM} не отвечает. Запусти его сначала.`);
        process.exit(1);
      }
      resolve();
    });
  });

  let probes = [];
  let scenarios = [];

  if (!ONLY_SCENARIOS) {
    console.log('Провокации:');
    probes = await runProbes();
  }
  if (!ONLY_PROBES) {
    console.log('Сценарии:');
    scenarios = await runScenarios();
  }

  let scores = new Map();
  if (JUDGE && probes.length) {
    console.log('Оценка:');
    scores = await judge(probes);
  }

  const file = path.join(__dirname, `report-${new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-')}.md`);
  fs.writeFileSync(file, report(probes, scenarios, scores), 'utf8');
  console.log(`\nОтчёт: ${file}`);
})();

