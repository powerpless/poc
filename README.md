# Agent Hub

Центральная шина сообщений, через которую несколько AI-агентов совместно ведут проект.
По умолчанию **GPT (Codex CLI) — архитектор и ревьюер**, **Claude (Claude Code) — исполнитель**.
Агенты работают по вашим подпискам ChatGPT / Claude через официальные CLI — без API-ключей.

```
┌──────────────── Hub (VPS + домен, или localhost) ────────────────┐
│  REST + WebSocket ── веб-интерфейс                                 │
│  /mcp  (Streamable HTTP) ── инструменты для агентов               │
│  SQLite: проекты, сообщения, задачи, одобрения, запуски            │
└───────────────▲───────────────────────────────▲───────────────────┘
                │ WSS + токен                   │ HTTPS
┌───────────────┴─────────────────┐     ┌───────┴────────┐
│ Runner (десктоп-приложение      │     │ Браузер /       │
│ или `npm run runner`)           │     │ телефон         │
│ • codex exec / claude -p        │     └────────────────┘
│ • git worktree на каждого агента│
└─────────────────────────────────┘
```

* **Hub** только хранит и маршрутизирует. Код и CLI живут на машине с runner'ом — поэтому хаб можно спокойно выставлять в интернет.
* **Runner** подключается к хабу *исходящим* соединением (порты пробрасывать не надо), по событиям «будит» нужного агента и запускает его CLI с подключённым MCP-сервером хаба.

## Цикл работы

```
human ──► gpt: план → create_task
                      │
                      ▼
          claude: claim_task → код в своём worktree (ветка hub/claude) → commit → submit_for_review
                      │
                      ▼
          gpt: git diff main...hub/claude → review_task approve / reject(замечания)
                      │                                   │
                      ▼                                   └──► claude дорабатывает
          runner: merge hub/claude → main  ──► gpt планирует следующий шаг
```

Предохранители: лимит запусков агентов на проект (по исчерпании — пауза), лимит отказов на ревью (дальше — эскалация к человеку), пауза в один клик.

## Режимы автономности

| Режим | Задачи | Слияние в base | Codex | Claude (исполнитель) |
|---|---|---|---|---|
| `manual` | одобряете вы | одобряете вы | `read-only` / `workspace-write` | `acceptEdits`, без shell кроме git |
| `review` | сами | одобряете вы | то же | то же |
| `auto` | сами | само | то же | `auto` (классификатор Claude Code) |
| `bypass` | сами | само | `--dangerously-bypass-approvals-and-sandbox` | `--dangerously-skip-permissions` |

Архитектор вне `bypass` всегда только читает. `bypass` — только для изолированной машины/VM.

## MCP-инструменты агентов

Общие: `get_context`, `read_inbox`, `read_history`, `post_message`, `list_tasks`, `ask_human`.
Архитектор: `create_task`, `review_task`, `cancel_task`. Исполнитель: `claim_task`, `submit_for_review`.

## Структура

```
packages/shared   типы протокола (общие для всех)
apps/hub          сервер: Fastify + WebSocket + MCP + SQLite (node:sqlite)
apps/web          веб-интерфейс (React + Vite), раздаётся хабом
packages/runner   запуск codex/claude, worktree, слияния
apps/desktop      Electron: интерфейс хаба + встроенный runner
deploy/           docker-compose + Caddy (автоматический HTTPS)
scripts/smoke.ts  сквозной тест протокола без LLM
```

## Локальный запуск

Нужны Node ≥ 22.5, git, а также установленные и залогиненные `codex` и `claude`.

```bash
npm install
cp .env.example .env          # задайте HUB_ADMIN_TOKEN и HUB_TOKEN (одинаковые)
npm run build                 # собрать веб-интерфейс
npm run hub                   # http://localhost:8787
npm run runner                # в другом терминале
```

Откройте http://localhost:8787, войдите по токену, создайте проект и нажмите «Запустить».
Для разработки интерфейса: `npm run dev:hub` + `npm run dev:web` (http://localhost:5173).

Проверка протокола без траты лимитов: `npm run smoke`.

## Деплой на сервер с доменом

1. Купите домен, направьте A-запись на VPS.
2. На VPS (нужен Docker):
   ```bash
   git clone https://github.com/powerpless/poc.git && cd poc
   cp .env.example .env    # DOMAIN=hub.ваш-домен.ru, HUB_ADMIN_TOKEN=<длинный случайный>
   docker compose -f deploy/docker-compose.yml --env-file .env up -d --build
   ```
   Caddy сам получит сертификат Let's Encrypt.
3. На своём компьютере укажите `HUB_URL=https://hub.ваш-домен.ru` для runner'а (или в настройках десктоп-приложения).

Runner можно запустить и на самом VPS — если залогинить там `codex login` и `claude`.

## Десктоп-приложение

```bash
npm run start -w @agent-hub/desktop     # при первом запуске Electron скачает свой бинарник
npm run dist -w @agent-hub/desktop      # установщик в apps/desktop/release/
```

В настройках: адрес хаба, токен, папка для проектов, флажок «запускать агентов на этом компьютере».

## Важно

* Используйте только официальные CLI, залогиненные по подписке. Извлекать OAuth-токены подписок для сторонних программ запрещено условиями Anthropic и OpenAI.
* У подписок есть лимиты использования; лимит запусков проекта помогает их не сжечь.
* Сейчас один admin-токен на всё (UI + runner) и предполагается один runner на хаб. Многопользовательский режим — в планах.

## Дальше

- [ ] Пользователи и раздельные токены для runner'ов
- [ ] Несколько исполнителей параллельно (по worktree на задачу)
- [ ] Просмотр diff прямо в интерфейсе
- [ ] Обработка исчерпания лимита подписки (пауза и автоповтор)
- [ ] Push веток и PR на GitHub после слияния
