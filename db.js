const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');

const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'salons.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
-- ===== Пользователи (учётные записи) =====
-- role 'admin' = владелец сети (полный доступ), 'staff' = логин администратора
-- объекта (только страница «Гости» своего объекта, см. admins.user_id)
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'staff',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ===== Объекты сети: салоны и сауна =====
CREATE TABLE IF NOT EXISTS salons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  address TEXT,
  phone TEXT NOT NULL,              -- основной виртуальный номер UIS объекта
  uis_line_id TEXT,
  type TEXT NOT NULL DEFAULT 'salon', -- salon | sauna
  checklist_mode TEXT NOT NULL DEFAULT 'template', -- template | custom (отвязан от шаблона)
  active INTEGER NOT NULL DEFAULT 1,  -- 0 = архив (удаление объекта = архивация)
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Доп. номера, привязанные к тому же объекту (например, номера с разных
-- рекламных площадок с переадресацией на салон) — основной номер из salons.phone
-- участвует в сопоставлении наравне с этими.
CREATE TABLE IF NOT EXISTS salon_phone_numbers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  phone TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_salon_phone_numbers_salon ON salon_phone_numbers(salon_id);

-- Текстовые метки, которыми UIS обозначает салон для звонков с номеров общего
-- меню — источник метки может быть разный (поле employees[].employee_full_name
-- из get.calls_report — бесплатно, тот же запрос; либо action_name успешного
-- плеча из get.call_legs_report — запасной вариант, отдельный запрос за деньги
-- дневного лимита). У одного салона может быть НЕСКОЛЬКО разных меток —
-- разные источники трафика (amoCRM-группа, IVR-сценарий и т.п.) называют его по-разному.
CREATE TABLE IF NOT EXISTS salon_uis_labels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_salon_uis_labels_salon ON salon_uis_labels(salon_id);

-- Номера с общим голосовым меню на несколько объектов сразу (например,
-- "нажмите 1 — Жара, нажмите 2 — VIP"): по такому номеру нельзя определить
-- объект напрямую — салон определяется по метке UIS (см. salon_uis_labels).
CREATE TABLE IF NOT EXISTS shared_ivr_numbers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Номера, заведомо НЕ относящиеся к этой сети (например, аккаунт UIS общий с
-- другим бизнесом/CRM) — звонки на них пропускаются молча, без логирования
-- как "непривязанные", чтобы не тянуть и не светить чужие данные.
CREATE TABLE IF NOT EXISTS excluded_call_numbers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Номера, с которых звонки не должны учитываться в статистике/отчётах
-- (например, личный номер владельца для проверки связи с админами — такой
-- звонок реален и доходит до салона, но не является обращением клиента и
-- искажает чек-лист/статистику). В отличие от excluded_call_numbers (тот
-- фильтрует по набранному номеру — чужой бизнес), здесь фильтр по номеру
-- ЗВОНЯЩЕГО — звонок просто не сохраняется вовсе.
CREATE TABLE IF NOT EXISTS excluded_caller_numbers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Пул номеров, размещённых в рекламе/анкетах/соцсетях — не для резолюции
-- салона (см. salon_phone_numbers/shared_ivr_numbers), а для отчёта "сколько
-- звонков дала каждая анкета/площадка". Сопоставление со звонками — по
-- calls.dialed_number (тот же нормализованный формат, что отдаёт UIS).
CREATE TABLE IF NOT EXISTS ad_phone_numbers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,   -- например "Анкета Алиса", "Телеграм-аккаунт"
  note TEXT,             -- произвольное поле, например ссылка на анкету
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ===== Администраторы =====
-- Отдельно от users: администратор существует как метка для ИИ даже без логина.
-- Не привязан к конкретному объекту — одни и те же люди выходят на смену в
-- разных салонах сети, ИИ узнаёт их по имени из разговора по всей сети.
-- salon_id — необязательный "домашний" объект, нужен только для входа на
-- страницу «Гости» (см. admins.user_id); в истории звонков объект виден
-- по каждому конкретному звонку (calls.salon_id), а не по этому полю.
CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  salon_id INTEGER REFERENCES salons(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'confirmed', -- confirmed | unconfirmed
  role TEXT NOT NULL DEFAULT 'admin',      -- admin | master (мастер взял трубку вместо администратора)
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  callout_phone TEXT, -- номер в приложении UIS, для клик-звонка
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_admins_salon ON admins(salon_id);

-- ===== Чек-лист-шаблоны =====
-- salon_id IS NULL  -> пункт общего шаблона (template = 'salon' | 'sauna')
-- salon_id указан   -> пункт конкретного объекта (добавка поверх шаблона,
--                      либо — если у объекта checklist_mode='custom' — часть
--                      его приватного списка после отвязки от шаблона)
CREATE TABLE IF NOT EXISTS checklist_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  template TEXT,                    -- 'salon' | 'sauna' | NULL (для salon_id-пунктов не важен)
  salon_id INTEGER REFERENCES salons(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- отключить конкретный пункт шаблона для конкретного объекта (объект остаётся на шаблоне)
CREATE TABLE IF NOT EXISTS checklist_overrides (
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES checklist_items(id) ON DELETE CASCADE,
  disabled INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (salon_id, item_id)
);

-- ===== Клиенты =====
-- Склейка по нормализованному номеру телефона по всей сети.
CREATE TABLE IF NOT EXISTS clients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT UNIQUE NOT NULL,
  name TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ===== Звонки =====
CREATE TABLE IF NOT EXISTS calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL,
  uis_call_id TEXT UNIQUE,
  direction TEXT NOT NULL DEFAULT 'in', -- in | out
  caller_phone TEXT,
  dialed_number TEXT, -- фактический номер объекта, на который позвонил клиент
                       -- (virtual_phone_number/communication_number от UIS) — для рейтинга номеров
  started_at TEXT NOT NULL,
  duration_sec INTEGER NOT NULL DEFAULT 0,
  is_answered INTEGER NOT NULL DEFAULT 0,
  recording_url TEXT,
  status TEXT NOT NULL DEFAULT 'new', -- new | processing | done | error | missed | skipped

  -- пропущенные / перезвоны (актуально для is_answered=0, direction='in')
  callback_call_id INTEGER REFERENCES calls(id) ON DELETE SET NULL,
  callback_status TEXT,   -- on_time | late | none
  callback_minutes INTEGER,

  transcript TEXT,
  detected_admin_name TEXT,
  matched_admin_id INTEGER REFERENCES admins(id) ON DELETE SET NULL,

  checklist_results TEXT, -- JSON [{item_id, text, state: yes|partial|no, evidence}]
  checklist_score REAL,
  checklist_total INTEGER,

  summary TEXT,
  strengths TEXT,
  weaknesses TEXT,
  recommendations TEXT,
  retention_advice TEXT,
  outcome TEXT, -- booking | interest | callback | refusal | spam

  error_message TEXT,
  processed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_calls_salon ON calls(salon_id);
CREATE INDEX IF NOT EXISTS idx_calls_status ON calls(status);
CREATE INDEX IF NOT EXISTS idx_calls_client ON calls(client_id);
CREATE INDEX IF NOT EXISTS idx_calls_started ON calls(started_at);

-- ===== Записи (bookings) =====
-- Создаются автоматически, когда ИИ находит в разговоре подтверждённую запись.
CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  call_id INTEGER REFERENCES calls(id) ON DELETE SET NULL,
  scheduled_at TEXT NOT NULL, -- дата/время записи (текст из разговора + попытка ISO-парсинга)
  scheduled_date TEXT,        -- YYYY-MM-DD, для выборок на день
  note TEXT,
  status TEXT NOT NULL DEFAULT 'upcoming', -- upcoming | arrived | no_show | cancelled
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_bookings_salon_date ON bookings(salon_id, scheduled_date);

-- ===== Визиты =====
-- Факт «дошёл/не дошёл»: либо привязан к записи, либо самостоятельный (гость с улицы).
CREATE TABLE IF NOT EXISTS visits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  booking_id INTEGER REFERENCES bookings(id) ON DELETE SET NULL,
  visited_date TEXT NOT NULL, -- YYYY-MM-DD
  arrived INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'walkin', -- booking | walkin | call (отметка «гость дошёл» в карточке звонка)
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_visits_client ON visits(client_id);
CREATE INDEX IF NOT EXISTS idx_visits_salon_date ON visits(salon_id, visited_date);

-- ===== Закрытие дня на странице «Гости» =====
CREATE TABLE IF NOT EXISTS day_closures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  closed_date TEXT NOT NULL,
  closed_at TEXT NOT NULL DEFAULT (datetime('now')),
  closed_by INTEGER REFERENCES users(id),
  UNIQUE(salon_id, closed_date)
);

-- ===== Настройки ИИ =====
CREATE TABLE IF NOT EXISTS ai_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  openai_api_key TEXT,
  company_context TEXT,
  transcribe_model TEXT NOT NULL DEFAULT 'gpt-4o-mini-transcribe',
  analysis_model TEXT NOT NULL DEFAULT 'gpt-5.6-luna',
  rub_per_usd REAL NOT NULL DEFAULT 90
);
INSERT OR IGNORE INTO ai_settings (id, rub_per_usd) VALUES (1, 90);

CREATE TABLE IF NOT EXISTS ai_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id INTEGER REFERENCES calls(id) ON DELETE SET NULL,
  kind TEXT NOT NULL, -- transcribe | analysis | report
  cost_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ===== Телефония UIS =====
CREATE TABLE IF NOT EXISTS telephony_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  uis_login TEXT,
  uis_api_key TEXT,
  poll_interval_sec INTEGER NOT NULL DEFAULT 300,
  callback_window_min INTEGER NOT NULL DEFAULT 5,
  enabled INTEGER NOT NULL DEFAULT 0,
  last_poll_at TEXT,
  uis_timezone_offset_hours INTEGER NOT NULL DEFAULT 5 -- UIS отдаёт/принимает время в часовом
    -- поясе аккаунта (не UTC) — по умолчанию 5 (Екатеринбург, без перехода на летнее время)
);
INSERT OR IGNORE INTO telephony_settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS call_out_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  outbound_virtual_number TEXT,
  enabled INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO call_out_settings (id) VALUES (1);
`);

// миграции для баз, созданных до появления новых колонок —
// CREATE TABLE IF NOT EXISTS не добавляет колонки в уже существующую таблицу
const salonColumns = db.prepare("PRAGMA table_info(salons)").all().map(c => c.name);
// на старых базах uis_action_name был единственной меткой на салон — переносим
// накопленные значения в salon_uis_labels (там может быть несколько меток),
// саму колонку не трогаем (DROP COLUMN не обязателен, просто больше не используется)
if (salonColumns.includes('uis_action_name')) {
  const old = db.prepare(`SELECT id, uis_action_name FROM salons WHERE uis_action_name IS NOT NULL AND uis_action_name != ''`).all();
  const insertLabel = db.prepare(`INSERT INTO salon_uis_labels (salon_id, label) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM salon_uis_labels WHERE salon_id = ? AND label = ?)`);
  for (const s of old) insertLabel.run(s.id, s.uis_action_name, s.id, s.uis_action_name);
}
const telephonyColumns = db.prepare("PRAGMA table_info(telephony_settings)").all().map(c => c.name);
if (!telephonyColumns.includes('uis_timezone_offset_hours')) {
  db.exec('ALTER TABLE telephony_settings ADD COLUMN uis_timezone_offset_hours INTEGER NOT NULL DEFAULT 5');
}
const callColumns = db.prepare("PRAGMA table_info(calls)").all().map(c => c.name);
if (!callColumns.includes('dialed_number')) {
  db.exec('ALTER TABLE calls ADD COLUMN dialed_number TEXT');
}

// администратор — это метка для ИИ по имени, не привязанная к конкретному
// объекту (могут выходить на смену в разных салонах сети): salon_id раньше
// был NOT NULL, теперь необязателен ("домашний" объект — только для входа
// на страницу «Гости», если он выдан). ALTER TABLE не умеет снимать
// NOT NULL/менять ON DELETE — пересобираем таблицу по стандартной схеме.
const adminsSalonCol = db.prepare("PRAGMA table_info(admins)").all().find(c => c.name === 'salon_id');
if (adminsSalonCol && adminsSalonCol.notnull) {
  db.pragma('foreign_keys = OFF');
  const rebuild = db.transaction(() => {
    db.exec(`
      CREATE TABLE admins_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        salon_id INTEGER REFERENCES salons(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'confirmed',
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        callout_phone TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO admins_new (id, salon_id, name, status, user_id, callout_phone, created_at)
        SELECT id, salon_id, name, status, user_id, callout_phone, created_at FROM admins;
      DROP TABLE admins;
      ALTER TABLE admins_new RENAME TO admins;
      CREATE INDEX IF NOT EXISTS idx_admins_salon ON admins(salon_id);
    `);
  });
  rebuild();
  db.pragma('foreign_keys = ON');
}

// роль карточки: 'admin' — администратор (звонки идут в Quality Score, рейтинг
// и зарплатные отчёты), 'master' — мастер, который иногда берёт трубку, когда
// администратор занят. Звонки мастера остаются привязанными к карточке и видны
// в истории (ничего не теряется), но в оценку администраторов не попадают.
const adminsColumns = db.prepare("PRAGMA table_info(admins)").all().map(c => c.name);
if (!adminsColumns.includes('role')) {
  db.exec("ALTER TABLE admins ADD COLUMN role TEXT NOT NULL DEFAULT 'admin'");
}

// контекстная оценка звонков (вес/критичность пункта чек-листа + подсказка,
// когда пункт не применим, чтобы ИИ не штрафовал за то, что в конкретной
// ситуации не требовалось) — см. тех. задание "контекстная оценка качества"
const checklistItemColumns = db.prepare("PRAGMA table_info(checklist_items)").all().map(c => c.name);
if (!checklistItemColumns.includes('weight')) {
  db.exec(`
    ALTER TABLE checklist_items ADD COLUMN weight INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE checklist_items ADD COLUMN critical INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE checklist_items ADD COLUMN salary_penalty_allowed INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE checklist_items ADD COLUMN partial_coefficient REAL NOT NULL DEFAULT 0.5;
    ALTER TABLE checklist_items ADD COLUMN not_applicable_hint TEXT;
  `);
}
const callColumns2 = db.prepare("PRAGMA table_info(calls)").all().map(c => c.name);
if (!callColumns2.includes('primary_scenario')) {
  db.exec(`
    ALTER TABLE calls ADD COLUMN primary_scenario TEXT;
    ALTER TABLE calls ADD COLUMN client_type TEXT;
    ALTER TABLE calls ADD COLUMN client_intent TEXT;
    ALTER TABLE calls ADD COLUMN critical_errors TEXT;
  `);
}

// placed_at — дата размещения/последней замены анкеты на этом номере (YYYY-MM-DD,
// в часовом поясе UIS): тренд анкеты считается только с этой даты, чтобы новая
// анкета на старом номере не унаследовала "хвост" плохих недель предыдущей
const adNumberColumns = db.prepare("PRAGMA table_info(ad_phone_numbers)").all().map(c => c.name);
if (!adNumberColumns.includes('placed_at')) {
  db.exec(`ALTER TABLE ad_phone_numbers ADD COLUMN placed_at TEXT;`);
}
db.exec(`
CREATE TABLE IF NOT EXISTS ad_trend_insights (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  content TEXT NOT NULL,  -- JSON {summary, replace:[{label, reason}], watch:[{label, reason}]}
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// Переадресация объекта на другой по расписанию (днём Рай -> 8 Марта, в
// будни НУАР -> 8 Марта): звонки на номер объекта в эти часы физически
// принимает другой салон, поэтому записываются за ним, а исходный объект
// сохраняется в calls.forwarded_from_salon_id.
// weekdays — '1,2,3,4,5' (1 = пн … 7 = вс); time_till <= time_from — окно
// через полночь; time_from = time_till — весь день.
db.exec(`
CREATE TABLE IF NOT EXISTS salon_forwarding (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  target_salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  weekdays TEXT NOT NULL,
  time_from TEXT NOT NULL,
  time_till TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);
const callColumns3 = db.prepare("PRAGMA table_info(calls)").all().map(c => c.name);
if (!callColumns3.includes('forwarded_from_salon_id')) {
  db.exec(`ALTER TABLE calls ADD COLUMN forwarded_from_salon_id INTEGER REFERENCES salons(id) ON DELETE SET NULL;`);
}

// ===== Fuckwell — отдельная сеть на телефонии МегаФон ВАТС (перенесена из
// crm.fuckwell.ru), см. fuckwell/. Время звонков хранится в UTC
// ("YYYY-MM-DD HH:MM:SS"), показывается в fw_settings.display_tz.
db.exec(`
CREATE TABLE IF NOT EXISTS fw_numbers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  phone TEXT NOT NULL UNIQUE,      -- нормализованный номер линии (см. fuckwell/groups.js)
  comment TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS fw_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT NOT NULL UNIQUE,    -- callid МегаФона
  number_id INTEGER REFERENCES fw_numbers(id) ON DELETE SET NULL,
  client_phone TEXT,
  diversion TEXT,
  telnum_name TEXT,
  direction TEXT,
  event_type TEXT,
  status TEXT,                     -- Success / missed / Busy / NotAvailable
  started_at TEXT,
  duration INTEGER,
  wait INTEGER,
  recording_url TEXT,
  raw_payload TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_fw_calls_moment ON fw_calls(started_at, created_at);
CREATE TABLE IF NOT EXISTS fw_analyses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT NOT NULL UNIQUE REFERENCES fw_calls(call_id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | processing | done | failed | skipped
  visit_probability INTEGER,       -- оценка ИИ 0..100, не доказанная вероятность
  ai_comment TEXT,
  signals TEXT,                    -- JSON-массив коротких признаков
  model TEXT,
  error TEXT,
  analyzed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS fw_excluded (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL,
  key TEXT NOT NULL UNIQUE,        -- последние 10 цифр
  comment TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS fw_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  megafon_crm_token TEXT,          -- «Ключ для авторизации в вашей CRM» из кабинета МегаФона
  megafon_api_key TEXT,
  recording_proxy_url TEXT,        -- российский мост для скачивания записей (record.php)
  bridge_secret TEXT,
  display_tz TEXT NOT NULL DEFAULT 'Asia/Yekaterinburg',
  ai_min_duration_sec INTEGER NOT NULL DEFAULT 5
);
INSERT OR IGNORE INTO fw_settings (id) VALUES (1);
`);
// salon — к какому салону относится номер; kind: 'anketa' — рекламный номер
// анкеты, 'salon' — прямой номер салона, на который переадресуются анкеты
const fwNumberColumns = db.prepare("PRAGMA table_info(fw_numbers)").all().map(c => c.name);
if (!fwNumberColumns.includes('salon')) {
  db.exec(`
    ALTER TABLE fw_numbers ADD COLUMN salon TEXT;
    ALTER TABLE fw_numbers ADD COLUMN kind TEXT NOT NULL DEFAULT 'anketa';
  `);
}

// salon_id — в какой салон ведёт номер из пула (анкета/реклама). Если задан,
// звонок на этот номер записывается в салон по номеру, а не по метке
// сотрудника UIS: несколько салонов могут принимать звонки одной SIM/сотрудником.
const adNumberColumns2 = db.prepare("PRAGMA table_info(ad_phone_numbers)").all().map(c => c.name);
if (!adNumberColumns2.includes('salon_id')) {
  db.exec(`ALTER TABLE ad_phone_numbers ADD COLUMN salon_id INTEGER REFERENCES salons(id) ON DELETE SET NULL;`);
}

// ===== Коллтрекинг (динамический, UIS) =====
// tracking_site — домен сайта, с которого позвонили (нормализованный, без www);
// tracking — JSON с источником, кампанией, UTM, поисковым запросом, страницей
// входа и данными посетителя из get.calls_report
const callColumns4 = db.prepare("PRAGMA table_info(calls)").all().map(c => c.name);
if (!callColumns4.includes('tracking_site')) {
  db.exec(`
    ALTER TABLE calls ADD COLUMN tracking_site TEXT;
    ALTER TABLE calls ADD COLUMN tracking TEXT;
    CREATE INDEX IF NOT EXISTS idx_calls_tracking_site ON calls(tracking_site);
  `);
}
db.exec(`
CREATE TABLE IF NOT EXISTS tracking_sites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain TEXT NOT NULL UNIQUE,     -- нормализованный домен: example.ru
  name TEXT,
  salon_id INTEGER REFERENCES salons(id) ON DELETE SET NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// ===== Факт визита гостя после звонка (отметка контролёра/владельца) =====
// Владелец слушает звонок и отмечает, что гость реально дошёл. Отметка живёт
// на самом звонке (а не отдельной таблицей), потому что откуда пришёл гость —
// это атрибуты звонка: dialed_number (анкета или прямой номер салона),
// salon_id и started_at (день звонка — к нему и привязываем отметку).
// NULL — не отмечено (в статистике ничего не меняется), 'came' — дошёл,
// 'no_show' — не дошёл (можно передумать и снять отметку).
const callColumns5 = db.prepare("PRAGMA table_info(calls)").all().map(c => c.name);
if (!callColumns5.includes('guest_status')) {
  db.exec(`
    ALTER TABLE calls ADD COLUMN guest_status TEXT;
    ALTER TABLE calls ADD COLUMN guest_marked_at TEXT;
    ALTER TABLE calls ADD COLUMN guest_marked_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS idx_calls_guest_status ON calls(guest_status);
  `);
}
// визит, созданный автоматически по отметке «гость дошёл» — чтобы отметку
// можно было отменить (вместе с визитом) и чтобы не задвоить гостя
const visitColumns = db.prepare("PRAGMA table_info(visits)").all().map(c => c.name);
if (!visitColumns.includes('call_id')) {
  db.exec('ALTER TABLE visits ADD COLUMN call_id INTEGER REFERENCES calls(id) ON DELETE SET NULL');
}

// ===== История привязки анкетных номеров к салонам =====
// Номер может переехать в другой салон (перепривязка в Настройках). История
// звонков при этом НЕ переписывается: у нового салона начинается своя история,
// а прошлые звонки остаются за тем салоном, который их реально принимал.
// Здесь храним, с какой даты номер принадлежит салону — по этой таблице
// считается, за кем числить звонок, если номер уже переезжал.
db.exec(`
CREATE TABLE IF NOT EXISTS ad_number_salon_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL,
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  valid_from TEXT NOT NULL,   -- ГГГГ-ММ-ДД, с какого дня номер в этом салоне
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_adnum_hist_phone ON ad_number_salon_history(phone, valid_from);
`);

// первичный владелец, если пользователей ещё нет
const usersCount = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
if (usersCount === 0) {
  const defaultPassword = process.env.ADMIN_DEFAULT_PASSWORD || 'admin123';
  const hash = bcrypt.hashSync(defaultPassword, 10);
  db.prepare(`INSERT INTO users (username, password_hash, full_name, role) VALUES (?, ?, ?, 'admin')`)
    .run('admin', hash, 'Владелец');
  console.log(`[db] Создан первичный владелец: логин "admin", пароль "${defaultPassword}" (смените после первого входа)`);
}

// стартовые шаблоны чек-листов, если пусто
const checklistCount = db.prepare('SELECT COUNT(*) AS c FROM checklist_items').get().c;
if (checklistCount === 0) {
  const salonDefaults = [
    'Представилась по имени',
    'Выяснила запрос (вид массажа, проблемные зоны, опыт/противопоказания)',
    'Назвала цену и длительность',
    'Предложила ближайшее время записи',
    'Предложила альтернативу, если время не подходит',
    'Уточнила имя клиента',
    'Подтвердила запись (дата, время, адрес)',
    'Вежливо завершила разговор'
  ];
  const saunaDefaults = [
    'Представилась',
    'Уточнила дату/время/количество человек',
    'Назвала тариф и что входит',
    'Рассказала про доп. услуги',
    'Предложила забронировать',
    'Подтвердила детали',
    'Вежливо завершила разговор'
  ];
  const stmt = db.prepare('INSERT INTO checklist_items (template, salon_id, text, position) VALUES (?, NULL, ?, ?)');
  salonDefaults.forEach((text, i) => stmt.run('salon', text, i));
  saunaDefaults.forEach((text, i) => stmt.run('sauna', text, i));
}

module.exports = db;
