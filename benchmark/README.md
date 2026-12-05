# Навантажувальне тестування Mess&Gags

Набір скриптів, який одним викликом піднімає **ізольовану** копію системи, засіває її даними,
проганяє навантаження справжнім зашифрованим трафіком і будує звіт із графіками.
Відповідає пункту 48 беклогу (масштаби 100 / 500 / 1000 користувачів, SLO: p95 доставки
< 200 мс і помилки < 1 %).

> Скрипти написані й покриті офлайн-тестами, але проти живої системи ще **не запускались**.
> Перший запуск варто робити з маленькими числами (див. «Швидкий старт»), щоб переконатися,
> що все працює на вашій машині.

## Зміст

1. [Що і чому вимірюється](#що-і-чому-вимірюється)
2. [Вимоги](#вимоги)
3. [Встановлення](#встановлення)
4. [Швидкий старт](#швидкий-старт)
5. [Що робить run.py](#що-робить-runpy)
6. [Ізоляція від dev-середовища](#ізоляція-від-dev-середовища)
7. [Сценарії і параметри](#сценарії-і-параметри)
8. [Профілі лімітів](#профілі-лімітів)
9. [Як читати звіт](#як-читати-звіт)
10. [Обмеження й застереження](#обмеження-й-застереження)
11. [Усунення проблем](#усунення-проблем)
12. [Прибирання](#прибирання)
13. [Ручний запуск і налагодження](#ручний-запуск-і-налагодження)
14. [Офлайн-тести](#офлайн-тести)
15. [Структура](#структура)

## Що і чому вимірюється

Головна відмінність від звичайного месенджера: **шифрування на клієнті**. Сервер не може
прочитати повідомлення, але перевіряє кожен конверт: епоху чату, те, що sender-key належить
відправнику, і підпис Ed25519 над AAD (`_validate_envelope`). Тому генератор навантаження не може
слати випадкові байти: кожен віртуальний користувач тут - повноцінний E2E-клієнт:

- публікує ідентичність пристрою (X25519 + Ed25519, приватна частина запечатана під Argon2id);
- на кожен чат і епоху створює sender-chain, **перевіряє ростер** (commitment `member_set_hash`
  і підпис прив'язки кожного учасника), обгортає ключ ланцюжка для кожного пристрою і підписує
  розподіл;
- запечатує кожне повідомлення з наступного індексу ратчета;
- при отриманні розгортає свій грант, перевіряє підпис розподілу, розшифровує конверт;
- вкладення шифрує AES-256-GCM (специфікація, розділ 4.5), ключ передає всередині конверта.

Уся криптографія - це **імпорт** Python-референсу з `src/api/app/domains/crypto/reference`
(того самого, проти якого `npm run interop` перевіряє Angular-клієнт), а не копія.
Тому інструмент - Locust (Python), а не k6.

**Головна метрика - затримка доставки:** час від `POST /messages/` відправника до моменту, коли
подія `new_message` прийшла на WebSocket кожного отримувача. Мітка часу відправки лежить
*всередині зашифрованого повідомлення*, тож отримувач дізнається її лише після справжнього
розшифрування; це працює і між кількома процесами Locust на одній машині. У статистиці Locust
це синтетичні «запити» типу `WS` з назвою `deliver [...]`.

Окремо збираються:

| Метрика | Де | Пояснення |
|---|---|---|
| `deliver [private]`, `deliver [group10]`, `deliver [4KB]` | Locust `WS`, samples | доставка, стабільний режим |
| `deliver [...] (first, key fetch)` | Locust `WS` | перше повідомлення кожного ланцюжка: отримувач спочатку тягне ростер і ключі; винесено окремо, щоб не псувати перцентилі |
| таймаути доставки | Locust failures | подія не прийшла за `BENCH_DELIVERY_TIMEOUT` (за замовчуванням 10 с). Redis pub/sub без підтверджень, тож без цього втрата непомітна |
| `deliver [...] (undecryptable)` | Locust failures | подія прийшла, але конверт не відкрився (немає гранту, поганий підпис) |
| `rekey [groupN]` | Locust `WS` | від події `key_epoch_started` до успішної публікації нового ланцюжка одним учасником |
| `rotation all-ready [groupN]` | Locust `WS` | від `add/delete-participants` власника до моменту, коли **всі** учасники знову можуть надсилати |
| `attachment e2e [5MB]` | Locust `WS` | від початку завантаження зашифрованого файлу до розшифрованих байтів у отримувача |
| `ws connect`, `ws reconnect` | Locust `WSCONN` | час WebSocket-handshake, включно з перепідключеннями (шторм) |
| HTTP-ендпоінти | Locust | `POST /messages [private]`, ростер, ключі, upload/download, історія, список чатів |
| CPU/RAM контейнерів | `docker_stats.csv` | `collect_stats.py` кожні ~2 с, лише контейнери bench-проєкту |
| лічильники сервера | `server_*.json` | операції Mongo, повільні запити Mongo (профайлер, >= 50 мс), Postgres, обидва Redis |

## Вимоги

- Windows 10/11, Linux або macOS; **Docker Desktop** (або Docker Engine + Compose v2.24+, потрібні
  теги `!override`).
- **Python 3.12+** на хості (генератор і звіт; сідер працює всередині контейнера api).
- Пам'ять: стек займає ~2-3 ГБ; на 1000 користувачів закладайте ще ~2-4 ГБ під Locust.
  Рекомендовано 16 ГБ RAM і щонайменше 6 ядер, віддані Docker Desktop.
- Вільні порти на 127.0.0.1: 4300, 8100, 5434, 27019, 9100, 9101.
- Файли `src/.env` і `src/api/.env` мають існувати (ті самі, що для dev-стеку; секрети з них
  у bench-стеку частково перевизначаються, див. нижче).

## Встановлення

PowerShell (Windows):

```powershell
cd D:\projects\NightShifts
py -3.12 -m venv benchmark\.venv
benchmark\.venv\Scripts\Activate.ps1
pip install -r benchmark\requirements.txt
```

Bash (Linux/macOS/Git Bash):

```bash
cd /path/to/NightShifts
python3.12 -m venv benchmark/.venv
source benchmark/.venv/bin/activate        # Git Bash: source benchmark/.venv/Scripts/activate
pip install -r benchmark/requirements.txt
```

Перевірка без Docker і без сервера (план прогону + офлайн-тести):

```bash
python benchmark/run.py --scenario delivery --users 100,500,1000 --dry-run
python -m pytest benchmark/tests -q
```

## Швидкий старт

Усі команди - з кореня репозиторію, з активованим venv. Docker Desktop має бути запущений.

```bash
# 1. Димовий прогін: 10 користувачів, 1 хвилина (перший раз ще й збирає образи - кілька хвилин)
python benchmark/run.py --scenario delivery --users 10 --duration 60s

# 2. Основна метрика на трьох масштабах
python benchmark/run.py --scenario delivery --users 100,500,1000 --duration 5m --workers 4

# 3. Межа пропускної здатності: +50 користувачів щохвилини, зупинка на порушенні SLO
python benchmark/run.py --scenario ramp --step-users 50 --step-time 60s --step-max 1000 --workers 4

# 4. Уся матриця (довго: ~1.5-2 години навантаження плюс засів)
python benchmark/run.py --matrix --workers 4
```

Після кожного запуску шлях до звіту друкується в кінці:
`benchmark/results/<час>-<сценарій>/report/index.html`.

## Що робить run.py

1. **Перевіряє машину:** чи запущено Docker, скільки RAM/CPU у хоста і в Docker VM, git-коміт
   (записується в `params.json`). Попереджає, якщо RAM < 4 ГБ або >300 користувачів в одному
   процесі Locust.
2. **Піднімає bench-стек** `docker compose -p messgags-bench ... up -d --build`, чекає API,
   застосовує міграції `alembic upgrade head`.
3. **Засіває дані** скриптом `seed/seed.py` усередині контейнера api (ліміти на час засіву вимкнені):
   пул акаунтів (реєстрація -> підстановка відомого OTP так само, як в інтеграційних тестах ->
   підтвердження -> вхід -> публікація ідентичності), а для кожного прогону - свіжі чати з увімкненим
   шифруванням. Пул акаунтів зберігається між запусками (`benchmark/.state/accounts.json`) і
   доповнюється за потреби.
4. Якщо `--limits on` - перестворює api/celery з `RATE_LIMIT_ENABLED=true`.
5. **Для кожного варіанта** (рівень користувачів, розмір групи, розмір повідомлення): знімок
   лічильників сервера, запуск `collect_stats.py`, Locust headless з CSV + HTML, зупинка збору,
   повторний знімок, лог api за час прогону.
6. **Зупиняє стек** (`down` без `-v`: томи лишаються, щоб наступний запуск не засівав усе заново).
   `--keep-up` - не зупиняти, `--down-volumes` - видалити й томи.
7. **Будує звіт** `report/build.py` по всій сесії.

## Ізоляція від dev-середовища

- Окремий compose-проєкт **`messgags-bench`** (`-p` має пріоритет над `name:` у
  `src/docker-compose.yml`): свої контейнери, мережа і томи (`messgags-bench_postgres_data`, ...).
  Dev-дані (`mess_and_gags_*`) не зачіпаються. `run.py` ніколи не викликає `docker compose` без
  `-p messgags-bench`, а `collect_stats.py` відмовляється працювати з проєктом `mess_and_gags`.
- Порти перенесено, тож bench-стек працює поруч із dev-стеком, і **все** (разом із gateway)
  прив'язано лише до `127.0.0.1`:

  | сервіс | dev | bench |
  |---|---|---|
  | gateway | 4200 | 4300 |
  | api | 8000 | 8100 |
  | postgres | 5433 | 5434 |
  | mongo | 27018 | 27019 |
  | rustfs | 9000/9001 | 9100/9101 |
  | redis, redis-events | не публікуються | не публікуються |

- Override `docker-compose.bench.yml` задає для api/celery через `environment:` (а не в
  `src/api/.env`): `RATE_LIMIT_TEST_BYPASS_TOKEN`, власний `SECRET_KEY` (dev-cookie тут
  недійсні й навпаки), `COOKIE_SECURE=false`, `ALLOWED_ORIGINS` для 4300, порожні
  `SMTP_USER/SMTP_PASSWORD` (лист підтвердження лише логується, а не йде через dev-поштову
  скриньку), uvicorn без `--reload`.
- Токен обходу і секрет генеруються випадково при першому запуску й лежать у
  `benchmark/.state/stack.json` (git-ignored).

> **Безпека.** `RATE_LIMIT_TEST_BYPASS_TOKEN` дозволяє будь-кому, хто його знає, обійти
> IP-ліміти реєстрації, входу й OTP, а також персональні ліміти на повідомлення. Він має
> існувати **лише** в цьому ізольованому стеку на loopback-портах. Ніколи не прописуйте його в
> `src/api/.env` і не вмикайте в розгортанні, до якого може дістатися реальний клієнт.
> `benchmark/.state/` містить приватні ключі тестових акаунтів - не комітьте і не переносьте.

## Сценарії і параметри

Загальні параметри `run.py`:

| Параметр | За замовч. | Що робить |
|---|---|---|
| `--scenario NAME` / `--matrix` / `--down` | - | що запускати (одне обов'язкове) |
| `--users 100,500,1000` | залежить від сценарію | один прогін на кожне значення |
| `--duration 5m` | залежить від сценарію | тривалість кожного прогону (`90s`, `5m`, `1h30m`) |
| `--spawn-rate 20` | 20 | скільки користувачів запускати за секунду |
| `--limits off\|on` | off | профіль лімітів сервера, див. нижче |
| `--workers N` | 1 | процеси Locust (master + N workers); ~1 на 300 користувачів |
| `--api-workers N` | 1 | процеси uvicorn у bench api |
| `--label TEXT` | - | мітка прогону (видно в порівняннях: «до/після», «limits on») |
| `--send-interval 5` | 5 с | пауза між відправками одного користувача (швидкість = users / interval) |
| `--chat-kind mixed` | mixed | `private` (пари), `group` (групи `--group-size`), `mixed` (кожен і в парі, і в групі) |
| `--slo-p95-ms 200`, `--slo-error 0.01` | 200, 1 % | пороги SLO для звіту і ramp |
| `--keep-up`, `--no-up`, `--no-build`, `--down-volumes`, `--dry-run`, `--no-report` | | керування стеком/звітом |

### 1. `delivery` - затримка доставки

Усі користувачі одночасно тримають WebSocket і з фіксованим темпом надсилають у свої чати;
вимірюється доставка кожному отримувачу (p50/p95/p99), окремо для приватних чатів і груп.

```bash
python benchmark/run.py --scenario delivery --users 100,500,1000 --duration 5m --chat-kind mixed --group-size 10
```

### 2. `ramp` - пропускна здатність до межі SLO

Ступінчасте навантаження (`--step-users` кожні `--step-time` до `--step-max`). Наприкінці кожного
кроку перевіряються p95 доставки за останні ~10 с і частка помилок кроку; при порушенні SLO тест
зупиняється після цього кроку (`--no-stop-on-breach` - іти до кінця). Звіт показує p95, помилки
і повідомлення/с на кожному кроці та позначає крок, де SLO зламано.

```bash
python benchmark/run.py --scenario ramp --step-users 50 --step-time 60s --step-max 1000 --workers 4
```

### 3. `idle` - одночасні WebSocket-з'єднання і шторм перепідключень

Користувачі лише тримають сокет із ping кожні 25 с. Звіт будує пам'ять api проти кількості
сокетів (лінійна апроксимація = КБ на з'єднання; кожен сокет - це ще й підписка на
`user:{id}` у redis-events). `--storm-every 60` - усі сокети одночасно (за годинником, у всіх
процесах) рвуться і перепідключаються з курсором (сервер відтворює пропущене або відповідає
`resync_required`); вимірюється `ws reconnect`.

```bash
python benchmark/run.py --scenario idle --users 100,500,1000 --duration 5m --storm-every 60
```

### 4. `fanout` - розмір групи і ротація епохи

Групи на 2 / 10 / 50 / 200 учасників (по одному прогону на розмір, `--users` округлюється до
цілих груп). Власник кожної групи кожні `--rotate-every` секунд по черзі додає й видаляє
запасний акаунт; при `history_visibility = joined` (за замовчуванням) це відкриває нову епоху.
Кожен учасник, отримавши `key_epoch_started`, одразу публікує новий ланцюжок (ростер ->
перевірка -> N обгорток -> публікація). Вимірюються `rekey` (один учасник) і
`rotation all-ready` (усі учасники групи; точно лише коли вся група в одному процесі Locust,
тобто з `--workers 1`).

```bash
python benchmark/run.py --scenario fanout --group-sizes 2,10,50,200 --users 200 --rotate-every 30 --duration 3m
```

### 5. `payload` - розмір повідомлення і вкладень

Текстові конверти 100 Б / 4 КБ / 64 КБ (розмір відкритого тексту) і зашифровані вкладення
100 КБ / 5 МБ / 50 МБ (завантаження `POST /files/upload` -> повідомлення з ключем у конверті ->
отримувач завантажує `GET /files/attachments/...` і розшифровує). «50MB» - це ліміт сервера
50 МіБ разом із 28 байтами nonce+tag. Для вкладень окремі `--attach-users` (4) і
`--attach-interval` (10 с), щоб не впертися в диск.

```bash
python benchmark/run.py --scenario payload --sizes 100B,4KB,64KB --attach-sizes 100KB,5MB,50MB --duration 3m
```

### 6. `history` - історія і список чатів

Засів (один раз, потім перевикористовується; `--reseed-history` - заново): окремі акаунти,
одна група з `--history-messages` (100 000) повідомлень і `--history-chats` (500) малих груп для
кожного з `--history-readers` (20) читачів. Повідомлення - справжні конверти з опублікованого
ланцюжка; за замовчуванням вони вставляються **напряму в MongoDB** через `MessageDocument`
застосунку (`--history-method mongo`, швидко), або через HTTP API (`--history-method api`,
повільно, але повний шлях). Під навантаженням вимірюються: найновіша сторінка, глибоке
гортання `before_id`, `messages/around/{id}`, список чатів (500 чатів, із лічильником
непрочитаних по 100 000 повідомлень) - перша сторінка і випадковий зсув.

```bash
python benchmark/run.py --scenario history --users 50,200 --duration 5m
```

### 7. Клієнт у браузері (заплановано)

Час розблокування (Argon2id), розшифрування 1000 повідомлень і рендер довгої розмови вимірюються
в браузері (Playwright + `performance.mark`) і належать фронтенд-частині. Цей набір скриптів
їх не покриває; місце для результатів - окремий звіт у `benchmark/results/`.

### 8. `soak` і `spike` - стійкість

`soak` - сценарій доставки на сталому навантаженні довго (за замовчуванням 1 год): шукайте
приріст пам'яті api в таблиці «Контейнери» і дрейф p95 на графіку в часі. Токени доступу живуть
30 хв, тому користувачі оновлюють їх (`/auth/refresh`) кожні 20 хв, а сокети перепідключаються.

`spike` - базове навантаження, раптово ×10 на `--spike-hold`, потім назад.

```bash
python benchmark/run.py --scenario soak --users 200 --duration 2h --workers 2
python benchmark/run.py --scenario spike --spike-base 50 --spike-factor 10 --spike-at 60s --spike-hold 60s --spike-after 120s --workers 4
```

### Матриця

`--matrix` проганяє `--matrix-scenarios` (за замовчуванням delivery, idle, history, fanout,
payload, ramp); delivery/idle/history - на кожному рівні `--matrix-users` (100,500,1000).
Результат - одна тека з підтеками сценаріїв і спільним звітом із порівняльними графіками.

```bash
python benchmark/run.py --matrix --matrix-users 100,500,1000 --workers 4
python benchmark/run.py --matrix --matrix-scenarios delivery,idle --matrix-users 100,500 --duration 3m
```

## Профілі лімітів

- **`--limits off` (сирі можливості, за замовчуванням).** api працює з `RATE_LIMIT_ENABLED=false`:
  жодних лімітів, вимірюється сама система.
- **`--limits on` (як у продакшні).** Ліміти ввімкнено. Заголовок обходу відправляється **лише**
  на `/auth/*` (весь трафік іде з однієї IP-адреси, і IP-ліміти реєстрації/входу інакше
  відрізали б усіх), тож персональні ліміти відправки (20 за 10 с, 200 за 10 хв, 300 за хвилину),
  завантажень (100 на годину) і публікацій ключів (60 за 5 хв) діють як для звичайного клієнта
  і видно у звіті як 429. Для `--send-interval 5` один користувач робить 120 відправок за 10 хв,
  тобто в межах лімітів; зменшіть інтервал, щоб побачити, як ліміти зрізають навантаження.

Порівняння двох профілів:

```bash
python benchmark/run.py --scenario delivery --users 100,500 --limits off --label raw
python benchmark/run.py --scenario delivery --users 100,500 --limits on  --label limits
python benchmark/report/build.py benchmark/results/<...-delivery-raw> benchmark/results/<...-delivery-limits>
```

Засів завжди виконується з вимкненими лімітами. Gateway (nginx, 30 запитів/с на IP) у вимірах не
бере участі: Locust ходить прямо в api на 8100, бо з однієї адреси nginx обмежив би все
навантаження до 30 r/s.

## Як читати звіт

`report/index.html` відкривається в будь-якому браузері без інтернету (графіки вбудовані як PNG).
Ті самі графіки лежать у `report/charts/`, зведення - у `summary.md` / `summary.json`.

- **Зведення.** Рядок на прогін: повідомлень/с, доставок, p50/p95/p99 доставки, таймаути, частка
  помилок (усе, що бачив Locust, разом із таймаутами доставки) і окремо HTTP-помилки, середній
  CPU і пікова RAM api, кількість рядків ERROR у лозі api, PASS/FAIL за SLO.
- **Затримка в часі.** p50/p95/p99 доставки у 5-секундних вікнах + p95 HTTP-відправки + лінія SLO.
  Зростання з часом при сталому навантаженні - накопичення черги або витік.
- **Навантаження, пропускна здатність, помилки.** Користувачі, запити/с, повідомлення/с,
  доставки/с; знизу - відсоток помилок. Якщо доставки/с перестають рости разом із
  повідомленнями/с, система не встигає розсилати.
- **Розподіл доставки.** Гістограма + CDF з позначками p50/p95/p99 і SLO. Довгий хвіст - паузи
  (GC, пул з'єднань, CPU, спільний із генератором).
- **Кроки навантаження (ramp).** p50/p95/p99 і помилки на кожному плато користувачів; вертикальна
  лінія - перший крок, де SLO порушено. Праворуч - повідомлення/с на кроці: точка, де крива
  перестає рости, і є пропускна здатність.
- **Пам'ять api проти WebSocket (idle).** Нахил лінії - КБ пам'яті на з'єднання.
- **Спеціальні заміри.** Box-plot для `rekey`, `rotation all-ready`, `attachment e2e`, `ws connect`.
- **CPU і пам'ять контейнерів.** Хто впирається першим: api (Python, один процес), mongodb,
  redis-events чи postgres. 100 % = одне ядро.
- **Лічильники сервера.** Скільки операцій Mongo/Postgres/Redis зроблено за прогін, повільні
  запити Mongo (профайлер), кількість з'єднань.
- **Порівняння (кілька прогонів).** Метрики проти кількості користувачів з лініями SLO; fan-out і
  ротація проти розміру групи; розмір повідомлення/вкладення проти часу; CDF різних прогонів;
  ресурси api; окремо для idle - пам'ять і handshake проти кількості сокетів.

## Обмеження й застереження

- **Одна машина.** Генератор і система ділять CPU і пам'ять (Docker Desktop - це ще й VM).
  Числа **відносні**: порівнюйте прогони між собою, а не з чужими бенчмарками. Locust
  попереджає в лозі, коли його процес перевищує 90 % CPU, - тоді додайте `--workers`.
- **Генератор теж шифрує.** Кожен користувач робить X25519/Ed25519/AES-GCM, як справжній
  клієнт; на великих групах обгортання ключів для 200 учасників - помітна робота генератора
  (час обгортки записується в samples як `client_wrap`).
- **WebSocket - per-user канали Redis.** Сервер публікує подію N разів (по разу на учасника) у
  `user:{id}` і пише її в потік повторного відтворення. Події > 32 КБ (64 КБ конверти) йдуть лише
  наживо, без відтворення.
- **Pub/sub без гарантій.** Втрату доставки видно як таймаут лише для отримувачів у тому самому
  процесі Locust (з `--workers 1` - точно; з кількома процесами - частково). Сама затримка
  вимірюється коректно і між процесами.
- **Ліміти.** У профілі `on` частина навантаження відсікається 429 - це очікувано і показує,
  що ліміти працюють. `EPOCH_STALE` під час ротації не рахується помилкою: клієнт перевипускає
  ланцюжок і повторює, як `MessageService`.
- **Перше повідомлення ланцюжка** включає завантаження ключів і рахується окремо.
- **Пул акаунтів спільний** між запусками: кожен прогін створює нові чати, тож старі акаунти
  поступово мають більше чатів. Для чистого виміру - `python benchmark/run.py --down --volumes`.
- **Історія вставляється напряму в Mongo** (лише обсяг; шлях запису вимірюють інші сценарії).
- **uvicorn за замовчуванням - один процес** (як у dev-стеку). `--api-workers 4` показує, як
  масштабується API горизонтально в межах однієї машини.
- Логування кожного запиту в api (loguru) теж частина вартості під навантаженням.

## Усунення проблем

| Симптом | Причина / що робити |
|---|---|
| `Docker daemon is not running` | запустіть Docker Desktop |
| `BENCH_BYPASS_TOKEN must be set` | ви запускаєте compose вручну - експортуйте змінні (див. нижче) |
| `bind: address already in use` на 4300/8100/... | порт зайнятий; звільніть або змініть у `docker-compose.bench.yml` |
| `bench API did not come up` | `docker compose -p messgags-bench -f docker-compose.yml -f ../benchmark/docker-compose.bench.yml logs api` (з `src/`) |
| `more users than seeded accounts` | запустіть через `run.py` (він доповнює пул) або вручну `seed.py accounts --count N` |
| усі `ws connect` падають з 403/1008 | Origin не в `ALLOWED_ORIGINS` або cookie не дійшла (`COOKIE_SECURE`) - перевірте override |
| `deliver ... (undecryptable)` | рідкісні гонки під час ротації очікувані; масові - проблема з грантами, дивіться `api_errors.txt` |
| багато `RATE_LIMITED` у `--limits on` | очікувано; для сирих вимірів - `--limits off` |
| `error while creating mount source path ... file exists` | WSL2 у Docker Desktop завис: перезапустіть Docker Desktop (`wsl --shutdown`) |
| Locust: `CPU usage above 90%` | додайте `--workers` |
| `ConnectionResetError` / `Too many open files` (Linux/macOS) | `ulimit -n 65535` перед запуском |

## Прибирання

```bash
python benchmark/run.py --down                 # зупинити bench-стек, томи лишити
python benchmark/run.py --down --volumes       # видалити й томи та стан пулу акаунтів
```

або вручну з `src/` (змінні потрібні лише для розбору файлу):

```bash
cd src
BENCH_BYPASS_TOKEN=x BENCH_SECRET_KEY=x docker compose -p messgags-bench -f docker-compose.yml -f ../benchmark/docker-compose.bench.yml down -v
```

```powershell
cd src
$env:BENCH_BYPASS_TOKEN="x"; $env:BENCH_SECRET_KEY="x"
docker compose -p messgags-bench -f docker-compose.yml -f ../benchmark/docker-compose.bench.yml down -v
```

Результати лежать у `benchmark/results/` і видаляються вручну.

## Ручний запуск і налагодження

```bash
# стек (з src/); значення беруться з benchmark/.state/stack.json, якщо run.py вже запускався
cd src
export BENCH_BYPASS_TOKEN=... BENCH_SECRET_KEY=... BENCH_RATE_LIMIT_ENABLED=false
docker compose -p messgags-bench -f docker-compose.yml -f ../benchmark/docker-compose.bench.yml up -d --build
docker compose -p messgags-bench -f docker-compose.yml -f ../benchmark/docker-compose.bench.yml exec -T api alembic upgrade head

# засів (у контейнері api)
docker compose -p messgags-bench -f docker-compose.yml -f ../benchmark/docker-compose.bench.yml \
  exec -T -e PYTHONPATH=/app api python /benchmark/seed/seed.py accounts --count 20
docker compose -p messgags-bench -f docker-compose.yml -f ../benchmark/docker-compose.bench.yml \
  exec -T -e PYTHONPATH=/app api python /benchmark/seed/seed.py topology --users 20 --kind mixed --group-size 5 --out /benchmark/.state/topology.json

# Locust з веб-інтерфейсом на http://localhost:8089
cd ..
BENCH_SCENARIO=delivery BENCH_BYPASS_TOKEN=... BENCH_RUN_DIR=benchmark/results/manual \
  locust -f benchmark/locustfile.py
```

Усі параметри генератора - змінні `BENCH_*` у `bench/config.py`.

## Офлайн-тести

```bash
python -m pytest benchmark/tests -q
```

Без сервера і без запуску контейнерів перевіряють:

- криптографію віртуального користувача проти референсу (конверт проходить ту саму перевірку
  підпису, що й `_validate_envelope`; ростер із підміною ключа відхиляється; грант розгортається;
  повідомлення відкриваються не по порядку; розміри конвертів у межах схеми);
- цикл `ChatUser` (відправка -> перевірка «сервером» у пам'яті -> подія -> отримання ключів ->
  розшифрування -> метрика `deliver`), включно з `EPOCH_STALE` і перевипуском ланцюжка;
- `locustfile.py` для кожного сценарію (`locust --list`);
- планування `run.py` і топології, команди Locust (одно- і багатопроцесні);
- розбір `docker stats`;
- генератор звіту на синтетичних фікстурах (`tests/fixtures`, згенеровані справжнім Locust без
  мережі: `python benchmark/tests/make_fixtures.py`);
- злиття compose-файлів через `docker compose config` (лише розбір; якщо Docker CLI недоступний -
  тест пропускається).

## Структура

```
benchmark/
  run.py                    єдина точка входу: стек -> засів -> Locust -> docker stats -> звіт
  locustfile.py             показує Locust лише потрібний клас користувача і форму навантаження
  collect_stats.py          docker stats bench-проєкту -> CSV
  docker-compose.bench.yml  override для ізольованого стеку
  requirements.txt          закріплені версії
  bench/                    клієнт: refcrypto (імпорт референсу), e2e, users, shapes, metrics, ...
  seed/seed.py              засів (працює в контейнері api)
  report/                   build.py, analysis.py, charts.py, loader.py, template.html.j2
  tests/                    офлайн-тести і синтетичні фікстури
  results/                  результати (git-ignored, крім README)
  .state/                   пул акаунтів, токен обходу (git-ignored)
```
