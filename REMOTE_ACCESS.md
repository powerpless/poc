# Удалённый доступ к Agent Hub

Схема по умолчанию: **хаб, runner и производственные инструменты работают на одной рабочей станции Windows**, а вы управляете ими из браузера откуда угодно через **Cloudflare Tunnel** (исходящее соединение, без открытых портов и белого IP) и **Cloudflare Access** (вход через вашу почту / Google / GitHub).

```
браузер ──HTTPS──► Cloudflare (Access: проверка личности) ──туннель──► cloudflared ──► 127.0.0.1:8787 хаб
                                                                                         ▲   │ WebSocket
                                                                                runner ──┘   ▼ агенты, инструменты
```

Раздельное размещение (хаб на VPS, runner дома) тоже поддерживается — см. «Хаб и runner на разных машинах».

---

## 1. Модель доступа (что важно знать)

| Кто | Чем входит | Что может |
|---|---|---|
| Вы (администратор) | браузер: токен администратора **один раз** → серверная сессия в cookie `HttpOnly; SameSite=Strict; Secure` (за HTTPS); или вход через Cloudflare Access | весь интерфейс и API |
| Скрипты администратора | заголовок `Authorization: Bearer <HUB_ADMIN_TOKEN>` | API |
| Runner | `Authorization: Bearer <RUNNER_TOKEN>` — собственный токен, выпущенный хабом (на хабе хранится только его SHA-256) | только `/api/runner/*` и сокет runner’а |
| Агенты (CLI) | персональный токен агента | только `/mcp` |

- Токены **никогда не передаются в URL** (`?token=` отклоняется). Файлы, видео и сокет браузера авторизуются cookie-сессией; плеер и превью — короткоживущими подписанными ссылками на конкретную версию.
- Изменяющие запросы с cookie требуют заголовок `x-agent-hub-csrf` (браузер другого сайта не может его отправить), WebSocket браузера — Origin этого же сайта.
- **MCP, эндпоинты runner’а и сокет runner’а — только локальные**: запрос, пришедший через туннель/прокси (заголовки `X-Forwarded-For`, `Cf-Connecting-Ip` и т. п.), получает `403`. Исключение — `HUB_REMOTE_RUNNER=1` для раздельного размещения.
- Режим автономности `bypass` для удалённой работы **не нужен**.
- 10 неудачных входов с одного IP → блокировка входа на 15 минут.
- Активные сессии видны в «Настройки → Активные сессии входа»; там же их можно завершить. «Выйти» удаляет сессию на хабе.

---

## 2. Локальный запуск

```powershell
copy .env.example .env      # затем задайте токены (см. ниже)
npm install
npm run build                # собрать веб-интерфейс
npm run hub                  # окно 1
npm run runner               # окно 2
```

Токены администратора и runner’а **независимы** и никогда не совпадают:

1. Сгенерируйте токен администратора и впишите в `.env`:
   ```powershell
   node -e "console.log(crypto.randomBytes(24).toString('hex'))"   # → HUB_ADMIN_TOKEN
   ```
2. Выпустите токен runner’а — хаб сохранит в базе только его хэш, а сам токен запишется в `.env` как `RUNNER_TOKEN`
   (старые `HUB_TOKEN` / `HUB_RUNNER_TOKEN` будут закомментированы, предыдущий `.env` сохранится рядом):
   ```powershell
   npm run runner:token
   ```
   Альтернатива — «Настройки → Токены runner’а → Выпустить» (токен показывается один раз).

Минимальный безопасный `.env` для одной машины:

```ini
HUB_HOST=127.0.0.1
HUB_ADMIN_TOKEN=<токен администратора>
HUB_URL=http://localhost:8787
RUNNER_TOKEN=<выпущен командой npm run runner:token>
```

Откройте http://localhost:8787 и войдите токеном администратора. Общего токена больше нет: хаб не принимает токен администратора от runner’а, а runner отказывается запускаться с токеном администратора.

---

## 3. Автоматический запуск на Windows

Супервизор `scripts/supervisor.mjs` держит запущенными хаб, runner и (по желанию) cloudflared: без окон и без браузера, перезапускает упавшие процессы (1 с … 60 с), проверяет `/api/health` хаба (3 неудачи подряд → перезапуск), корректно останавливает (сначала `shutdown`, через 10 с — завершение всего дерева процессов), пишет логи в `data\logs\*.log` (ротация по 10 МБ).

```powershell
# установить автозапуск при входе в Windows (добавьте -WithTunnel, чтобы запускать и cloudflared)
powershell -ExecutionPolicy Bypass -File scripts\windows\install-autostart.ps1
# проверить без изменений
powershell -ExecutionPolicy Bypass -File scripts\windows\install-autostart.ps1 -DryRun
# запустить сейчас
Start-ScheduledTask -TaskName "Agent Hub"
# состояние: задача, компоненты, здоровье хаба, heartbeat runner'а, хвосты логов
powershell -ExecutionPolicy Bypass -File scripts\windows\status.ps1
# остановить / удалить автозапуск
npm run supervisor:stop
powershell -ExecutionPolicy Bypass -File scripts\windows\uninstall-autostart.ps1
```

Вручную (без Планировщика): `npm run supervisor`, `npm run status`, `npm run supervisor:stop`.

### Ограничение официальных CLI

`codex` и `claude` хранят вход **в профиле вашего пользователя** (и в диспетчере учётных данных Windows). Служба Windows или задача «выполнять для всех пользователей» без входа в систему работает под другим контекстом, и агенты не смогут авторизоваться. Поэтому задача создаётся **«при входе пользователя в систему»**, в его интерактивной сессии; механизм входа CLI не меняется.

Чтобы станция была полностью автономной после перезагрузки: включите автоматический вход для этой учётной записи (например, Sysinternals **Autologon** — пароль хранится зашифрованным в LSA) и блокируйте экран (`Win+L`) — задача стартует после каждой загрузки. Карточка «Рабочая станция» в настройках показывает тип сессии; «служебная» означает, что входы CLI недоступны.

Отключите сон: «Параметры → Система → Питание → Переводить в спящий режим: Никогда».

---

## 4. Cloudflare Tunnel

Нужен аккаунт Cloudflare и домен, подключённый к Cloudflare (DNS у Cloudflare). Хаб должен слушать только loopback: `HUB_HOST=127.0.0.1`.

### Вариант А — туннель из панели (проще)

1. Установите cloudflared: `winget install --id Cloudflare.cloudflared`.
2. Zero Trust → Networks → Tunnels → **Create a tunnel** → Cloudflared → имя `agent-hub` → скопируйте **токен**.
3. **Public Hostname**: `hub.<ваш-домен>` → Service `HTTP` → `127.0.0.1:8787`.
4. Впишите токен в `.env`: `TUNNEL_TOKEN=<токен>` и установите автозапуск с туннелем: `install-autostart.ps1 -WithTunnel`.
   (Альтернатива: `cloudflared service install <токен>` — cloudflared как служба Windows; хаб и runner — супервизором.)

### Вариант Б — именованный туннель с конфигом

```powershell
cloudflared tunnel login
cloudflared tunnel create agent-hub
cloudflared tunnel route dns agent-hub hub.example.com
copy deploy\cloudflared\config.example.yml $env:USERPROFILE\.cloudflared\config.yml   # подставьте UUID и путь
```

В `.env`: `CLOUDFLARED_TUNNEL=agent-hub` (и при необходимости `CLOUDFLARED_CONFIG=...`). Пример конфига дополнительно отвечает `404` на `/mcp` и `/api/runner/` прямо на краю Cloudflare.

### Что работает через туннель

API, WebSocket (живые события; ping каждые 25 с, таймаут простоя Cloudflare — 100 с), потоковое видео и аудио с перемоткой (HTTP Range), подписанные ссылки, скачивание артефактов, загрузка файлов в профили. Ограничение Cloudflare на размер тела запроса (100 МБ на бесплатном плане) касается только загрузки из браузера: артефакты runner передаёт хабу локально.

---

## 5. Собственный домен

1. Купите домен у любого регистратора (или перенесите).
2. Cloudflare → **Add a site** → бесплатный план → у регистратора замените NS-серверы на выданные Cloudflare; дождитесь статуса Active.
3. Создайте туннель (раздел 4) с hostname `hub.<домен>` — запись DNS (CNAME на туннель) появится автоматически.
4. В `.env`: `HUB_PUBLIC_URL=https://hub.<домен>`.

---

## 6. Cloudflare Access

Access проверяет личность **до** того, как запрос попадёт в туннель; хаб дополнительно **проверяет подпись** выданного Access JWT — заголовкам вроде `Cf-Access-Authenticated-User-Email` он не доверяет.

1. Zero Trust → Access → Applications → **Add an application** → Self-hosted → домен `hub.<домен>`.
2. Policy: Allow → Include → Emails → ваш адрес (или группа). Identity provider — One-time PIN, Google, GitHub…
3. В настройках приложения скопируйте **Application Audience (AUD) Tag**.
4. В `.env`:

```ini
CF_ACCESS_TEAM_DOMAIN=<team>.cloudflareaccess.com
CF_ACCESS_AUD=<AUD Tag>
CF_ACCESS_ALLOWED_EMAILS=you@example.com
CF_ACCESS_ENFORCE=1
```

Что проверяет хаб: подпись RS256 по ключам `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` (кэш 1 ч, обновление при новом `kid`), издателя (`iss`), аудиторию (`aud`), срок действия, e-mail из списка. С `CF_ACCESS_ENFORCE=1` любой запрос, пришедший через туннель, без валидного JWT получает `401` — даже с токеном администратора. Локальные запросы (runner, агенты, `http://localhost`) не затрагиваются.

Вход: откройте `https://hub.<домен>` → страница Access → после входа хаб сам создаёт сессию (SSO), токен не нужен. Вход токеном тоже остаётся (через Access).

**Десктоп-приложение и скрипты через туннель** при включённом Access потребуют сервисный токен Access или прямой локальный доступ; на самой рабочей станции используйте `http://localhost:8787`.

---

## 7. Безопасная конфигурация — чек-лист

- [ ] `HUB_HOST=127.0.0.1` (снаружи хаб доступен только через туннель).
- [ ] Длинный случайный `HUB_ADMIN_TOKEN`; runner с **собственным** `RUNNER_TOKEN` (`npm run runner:token`); `.env` не коммитится.
- [ ] Cloudflare Access с политикой на ваш e-mail, `CF_ACCESS_ENFORCE=1`, `CF_ACCESS_ALLOWED_EMAILS`.
- [ ] `HUB_REMOTE_RUNNER` **не задан** (MCP и эндпоинты runner’а только локальные).
- [ ] Режим автономности проектов — не `bypass` без необходимости.
- [ ] Платные интеграции (ElevenLabs) включены только при необходимости; в режиме manual платные операции требуют согласования.
- [ ] Время от времени проверяйте «Настройки → Активные сессии входа»; при потере устройства — «Завершить все, кроме текущей» и смена `HUB_ADMIN_TOKEN`.
- [ ] Резервная копия `data\hub.db` (и `data\artifacts`, `data\profiles`).

---

## 8. Хаб и runner на разных машинах

Хаб на VPS (`deploy/docker-compose.yml` + Caddy с автоматическим HTTPS), runner на рабочей станции:

```ini
# хаб (.env на VPS)
DOMAIN=hub.example.com
HUB_ADMIN_TOKEN=...
# хэш токена runner'а (сам токен на VPS не хранится):
#   node -e "console.log(require('crypto').createHash('sha256').update(process.argv[1]).digest('hex'))" <RUNNER_TOKEN>
HUB_RUNNER_TOKEN_SHA256=<sha256 токена runner'а>
# docker-compose уже задаёт HUB_REMOTE_RUNNER=1, HUB_PUBLIC_URL, HUB_TRUST_PROXY

# runner (.env на рабочей станции)
HUB_URL=https://hub.example.com
RUNNER_TOKEN=<токен runner'а, например: node -e "console.log('rnr_'+crypto.randomBytes(32).toString('base64url'))">
RUNNER_MCP_URL=https://hub.example.com
```

Большие артефакты (больше `HUB_ARTIFACT_MAX_MB`) в этом режиме идут потоком с рабочей станции через runner. Альтернативный прокси — `deploy/nginx.example.conf` (WebSocket, без буферизации медиа).

---

## 9. Большие медиафайлы

Версии больше `HUB_ARTIFACT_MAX_MB` (по умолчанию 2048 МБ) остаются только на runner’е. Просмотрщик воспроизводит их **потоком с runner’а** по авторизованному каналу: хаб запрашивает нужный диапазон байт, runner отдаёт ровно его (без копии на хабе, перемотка работает, обрыв в браузере останавливает передачу). Оригинал скачивается так же (нужна сессия). Для быстрого просмотра кнопка «Сделать уменьшенное превью» запускает инструмент FFmpeg (360p) — превью регистрируется отдельным артефактом. Если runner выключен, такие файлы недоступны (понятная ошибка 503).

---

## 10. Диагностика

| Симптом | Что проверить |
|---|---|
| `scripts\windows\status.ps1`: hub health unreachable | `data\logs\hub.log`; занят ли порт: `netstat -ano | findstr :8787`; не запущен ли второй хаб вручную |
| Runner offline в настройках | `data\logs\runner.log`; токен runner’а выпущен и не отозван («Настройки → Токены runner’а»), в `.env` runner’а задан `RUNNER_TOKEN`; «последняя ошибка» в карточке «Рабочая станция» |
| «Сессия: служебная» | runner запущен без входа пользователя — CLI не авторизованы; используйте задачу «при входе» + Autologon |
| Агенты не логинятся | `codex login status` / `claude` в той же учётной записи; «Настройки → провайдер → Проверить» |
| `401 Cloudflare Access: …` | `CF_ACCESS_AUD` (AUD Tag приложения), `CF_ACCESS_TEAM_DOMAIN`, e-mail в `CF_ACCESS_ALLOWED_EMAILS`, часы компьютера |
| `403 cross-site WebSocket refused` | откройте интерфейс по тому же адресу, что в `HUB_PUBLIC_URL`, или добавьте адрес в `HUB_ALLOWED_ORIGINS` |
| `403 MCP is local-only` | агенты должны ходить на `http://localhost:8787` (`RUNNER_MCP_URL` не указывать на публичный домен), либо `HUB_REMOTE_RUNNER=1` при раздельном размещении |
| `429` при входе | 10 неудачных попыток — подождите 15 минут (или перезапустите хаб) |
| Видео не перематывается через прокси | прокси должен пропускать `Range` и не буферизовать (`proxy_buffering off` / `flush_interval -1`) |
| Туннель не поднимается | `data\logs\tunnel.log`; `cloudflared tunnel info agent-hub`; токен/конфиг в `.env` |

---

## 11. Обновление приложения

```powershell
npm run supervisor:stop          # или: Stop-ScheduledTask -TaskName "Agent Hub"; npm run supervisor:stop
copy data\hub.db data\hub.db.bak-%date:~-4%%date:~3,2%%date:~0,2%
git pull
npm install
npm run build
npm run typecheck
Start-ScheduledTask -TaskName "Agent Hub"   # или npm run supervisor
powershell -ExecutionPolicy Bypass -File scripts\windows\status.ps1
```

Миграции базы данных выполняются автоматически при старте хаба. Открытые в браузере сессии сохраняются; после обновления обновите страницу (Ctrl+F5).
