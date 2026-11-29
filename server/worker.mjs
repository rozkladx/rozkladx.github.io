// RozkladX — серверна частина: оновлює всі дані за таймером, браузери лише читають готові файли.
//
//   тривоги  — кожні ALERT_SEC с (типово 20) напряму з ubilling.net.ua (без проксі r.jina.ai)
//   заміни   — кожні ORDERS_MIN хв (типово 5) у робочий час; уночі — раз на годину
//   розклади — щодня о SCHEDULE_HOURS за Києвом (типово 4 і 7) + одразу після запуску
//
// Результат — у DATA_DIR (типово data/live/ поруч із сайтом):
//   alerts.json, orders.json, schedules.json, overrides.json, status.json
// Сайт сам помічає data/live/alerts.json і переходить у «серверний режим» (див. js/app.js → liveBase).
//
// Запуск (з кореня репозиторію):  node server/worker.mjs
// Як службу — див. server/README.md (systemd).  Залежності: Node 18+, `npm install` у tools/.
import { spawn } from 'node:child_process';
import { access, copyFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = resolve(ROOT, process.env.DATA_DIR || 'data/live');
const ALERT_SEC = Number(process.env.ALERT_SEC || 20);
const ORDERS_MIN = Number(process.env.ORDERS_MIN || 5);
const SCHEDULE_HOURS = String(process.env.SCHEDULE_HOURS || '4,7').split(',').map(Number);
const ALERTS_URL = process.env.ALERTS_URL || 'https://ubilling.net.ua/aerialalerts/';
const UA = { 'User-Agent': 'RozkladX server (+https://rozkladx.github.io/)' };

const log = (...a) => console.log(new Date().toISOString().slice(0, 19).replace('T', ' '), ...a);
const kyiv = () => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Kyiv', hour: 'numeric', minute: 'numeric', weekday: 'short', hourCycle: 'h23' })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { hour: Number(p.hour), minute: Number(p.minute), weekday: p.weekday, date: new Date().toLocaleDateString('sv', { timeZone: 'Europe/Kyiv' }) };
};

// запис «через тимчасовий файл»: nginx ніколи не віддасть напівзаписаний JSON
async function writeJson(name, obj) {
  const f = join(DATA_DIR, name);
  await writeFile(f + '.tmp', JSON.stringify(obj));
  await rename(f + '.tmp', f);
}

/* ---------- Тривоги ---------- */
let lastAlert = null;
async function pollAlerts() {
  try {
    const r = await fetch(ALERTS_URL, { headers: UA, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    if (!j || !j.states) throw new Error('немає поля states');
    // старіша копія, ніж уже записана, — не перезаписуємо (захист від кешу джерела)
    if (lastAlert && j.cachedat && lastAlert.cachedat && j.cachedat < lastAlert.cachedat) return;
    lastAlert = j;
    await writeJson('alerts.json', { checkedAt: new Date().toISOString(), cachedat: j.cachedat || null, source: 'ubilling.net.ua', states: j.states });
  } catch (e) {
    log('тривоги:', e.message);
    // помилку теж фіксуємо: сайт побачить старий checkedAt і перейде на запасне джерело
  }
}

/* ---------- Заміни й розклади: той самий tools/build-data.mjs, що й у GitHub Actions ---------- */
let busy = false;
function runBuild(args, what) {
  if (busy) { log(what + ': попередній запуск ще працює, пропускаю'); return Promise.resolve(); }
  busy = true;
  return new Promise((done) => {
    const p = spawn(process.execPath, [join(ROOT, 'tools/build-data.mjs'), ...args], {
      cwd: ROOT, env: { ...process.env, DATA_DIR }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    const kill = setTimeout(() => p.kill('SIGKILL'), 15 * 60 * 1000);
    p.on('close', (code) => {
      clearTimeout(kill);
      busy = false;
      const summary = out.split('\n').filter((l) => l && !l.startsWith('✓')).slice(-4).join(' | ');
      log(`${what}: ${code === 0 ? 'ok' : 'помилка ' + code} — ${summary}`);
      done();
    });
  });
}

// перший запуск: беремо дані з репозиторію (data/*.json), щоб сайт одразу мав що показати
async function seed() {
  await mkdir(DATA_DIR, { recursive: true });
  for (const f of ['schedules.json', 'orders.json', 'overrides.json', 'status.json']) {
    const to = join(DATA_DIR, f);
    try { await access(to); } catch (e) {
      try { await copyFile(join(ROOT, 'data', f), to); log('скопійовано', f); } catch (e2) { /* немає в репо */ }
    }
  }
}

async function main() {
  await seed();
  log(`старт: дані → ${DATA_DIR}; тривоги кожні ${ALERT_SEC} с, заміни кожні ${ORDERS_MIN} хв, розклади о ${SCHEDULE_HOURS.join(', ')}:00`);
  await pollAlerts();
  setInterval(pollAlerts, ALERT_SEC * 1000);

  await runBuild([], 'розклади+заміни (старт)');
  let lastOrders = Date.now();
  let lastScheduleKey = '';
  setInterval(async () => {
    const k = kyiv();
    const key = k.date + ' ' + k.hour;
    if (SCHEDULE_HOURS.includes(k.hour) && key !== lastScheduleKey) {
      lastScheduleKey = key;
      lastOrders = Date.now();
      await runBuild([], 'розклади+заміни');
      return;
    }
    const workTime = k.weekday !== 'Sun' && k.hour >= 7 && k.hour < 21;
    const every = (workTime ? ORDERS_MIN : 60) * 60 * 1000;
    if (Date.now() - lastOrders >= every) {
      lastOrders = Date.now();
      await runBuild(['--only-orders'], 'заміни');
    }
  }, 30 * 1000);
}

process.on('SIGTERM', () => { log('зупинка'); process.exit(0); });
main();
