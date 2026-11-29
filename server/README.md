# Серверна частина RozkladX

**Ідея:** дані оновлює один процес на сервері за таймером, а браузери лише читають готові файли.
Раніше кожен відкритий сайт сам ходив у Google (заміни, кожні 10 хв) і в проксі тривог (кожні 30 с):
200 відвідувачів = 200 однакових запитів, а проксі тривог пропускає лише 20 запитів/хв з однієї IP.

```
                ┌──────────── сервер (kai-teh.jwkrush.com.ua) ────────────┐
 ubilling ──20с──▶                                                       │
 Google   ──5хв──▶  server/worker.mjs  ──▶  data/live/*.json  ──▶  nginx ─┼──▶ браузери (лише читають)
 PDF коледжу ─4:00, 7:00─▶                                               │
                └─────────────────────────────────────────────────────────┘
```

| Файл у `data/live/` | Що | Як часто |
|---|---|---|
| `alerts.json` | тривоги всіх регіонів | кожні 20 с |
| `orders.json` | розпорядження про заміни (архів) | кожні 5 хв (7:00–21:00), уночі раз на годину |
| `schedules.json`, `status.json` | розклади всіх груп з PDF | щодня о 4:00 і 7:00 за Києвом + при старті |
| `overrides.json` | правки старост із Supabase | разом із замінами |

Сайт **сам** вмикає серверний режим, якщо знаходить свіжий `data/live/alerts.json` (молодший за 3 хв).
Якщо воркер зупинився — сайт автоматично повертається до старого способу (Google + проксі тривог),
тож нічого не ламається. На GitHub Pages воркера немає — там усе працює як раніше.

## Встановлення (Linux, Node 18+)
```bash
cd /var/www/kai-teh            # папка, з якої nginx віддає сайт (клон репозиторію)
git pull
cd tools && npm install --omit=dev && cd ..
node server/worker.mjs         # перевірка вручну; Ctrl+C — зупинити
```
У консолі мають з'явитися рядки `старт…` і `розклади+заміни (старт): ok — … 60/60 груп`.

### Як служба (systemd) — `/etc/systemd/system/rozkladx.service`
```ini
[Unit]
Description=RozkladX data worker
After=network-online.target

[Service]
WorkingDirectory=/var/www/kai-teh
ExecStart=/usr/bin/node server/worker.mjs
Restart=always
RestartSec=10
User=www-data
# необов'язково: Environment=ALERT_SEC=20 ORDERS_MIN=5 SCHEDULE_HOURS=4,7

[Install]
WantedBy=multi-user.target
```
```bash
sudo systemctl daemon-reload && sudo systemctl enable --now rozkladx
journalctl -u rozkladx -f      # журнал
```
Користувач служби (`www-data`) має мати право писати в `data/live/`.

### nginx — щоб браузери не кешували живі дані
```nginx
location /data/live/ {
    add_header Cache-Control "no-cache, must-revalidate";
    gzip on; gzip_types application/json;
}
```

### Оновлення коду сайту
`data/live/` і `.env` — у `.gitignore`, тож `git pull` (вручну чи з cron) їх не чіпає й не конфліктує.
Після `git pull` службу перезапускати треба лише якщо змінився `server/` або `tools/`:
`sudo systemctl restart rozkladx`.

## Навантаження в браузері
- Анімований фон тепер **вимкнено за замовчуванням** (⚙️ → Інше → «Анімований фон»). Саме рухомі розмиті
  «кулі» фону разом зі «скляними» панелями давали ~12–15 % CPU у спокої.
- Індикатор звуку в мікшері більше не крутиться 60 разів на секунду, коли налаштування закриті.

## База даних (пропозиція, ще не реалізовано)
Зараз файлів достатньо: дані маленькі (розклади ~270 КБ), а nginx віддає статику найшвидше.
База знадобиться для **історії** (усі версії розкладів і всі розпорядження) і для аналітики.
Пропозиція схеми для MariaDB (сервер `jwkrush.com.ua`, база `kai-teh`) — той самий зміст, що й
`supabase/history.sql`, але для MySQL:

```sql
-- групи з сайту коледжу (поточний список)
CREATE TABLE groups_ (
  name        VARCHAR(40) PRIMARY KEY,           -- «П-42», «О-41, О-40»
  course      TINYINT NOT NULL,
  pdf_url     VARCHAR(500) NOT NULL,
  sort        SMALLINT NOT NULL DEFAULT 0,
  active      BOOLEAN NOT NULL DEFAULT TRUE,     -- зникла з сайту коледжу → FALSE (історія лишається)
  last_error  VARCHAR(500) NULL,
  checked_at  DATETIME NOT NULL
) CHARACTER SET utf8mb4;

-- кожна НОВА версія розкладу групи (однакові поспіль не дублюються — порівнюємо hash)
CREATE TABLE schedule_versions (
  id          BIGINT AUTO_INCREMENT PRIMARY KEY,
  group_name  VARCHAR(40) NOT NULL,
  title       VARCHAR(200) NOT NULL DEFAULT '',
  schedule    JSON NOT NULL,                     -- {"1": {"monday": [{n, t} | null, …]}, "2": {…}}
  hash        CHAR(16) NOT NULL,
  fetched_at  DATETIME NOT NULL,
  KEY by_group_time (group_name, fetched_at),
  FOREIGN KEY (group_name) REFERENCES groups_(name) ON UPDATE CASCADE
) CHARACTER SET utf8mb4;

-- розпорядження про заміни: усі, без ліміту
CREATE TABLE orders_ (
  order_key     VARCHAR(80) PRIMARY KEY,         -- «№|дата», як у data/orders.json
  order_date    DATE NULL,
  csv           MEDIUMTEXT NOT NULL,             -- сирий CSV із «Заміни.xlsx»
  first_seen_at DATETIME NOT NULL,
  updated_at    DATETIME NOT NULL,
  KEY by_date (order_date)
) CHARACTER SET utf8mb4;
```
Чому так: розклад зберігається цілим JSON на групу (його завжди читають цілком, а сайт уже вміє з ним
працювати), історія — окремими рядками з індексом «група + час», заміни — сирим CSV (розбирає сайт,
тож зміни формату коледжу не ламають базу). Окрему таблицю «пар» (група × тиждень × день × пара)
варто додавати, лише якщо знадобиться пошук/аналітика по парах (наприклад, «усі пари викладача за
семестр») — тоді її можна будувати з `schedule_versions`.

Підключення до БД воркер братиме з `.env` (не в репозиторії!):
```
DB_HOST=…  DB_PORT=3306  DB_NAME=kai-teh  DB_USER=…  DB_PASSWORD=…
```
