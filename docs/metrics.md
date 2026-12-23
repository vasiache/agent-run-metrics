# План переделки метрик на схему session / subsession

Документ заменяет подход со слотами из прежнего анализа. Сохраняем идентичность
запусков через лейблы `session` (корень) и `subsession` (субсессия), а рост
кардинальности сдерживаем ограничением набора метрик, удалением завершённых
групп метрик и агрегацией без session для трендов. Подготовлен 2026-12-18.

---

## 1. Целевая схема лейблов

| Лейбл | Значение | Когда ставится |
|---|---|---|
| `session` | id корневой сессии | всегда |
| `subsession` | id субсессии | только у субсессии; у основной сессии лейбла нет |
| `kind` | тип токенов: `input`, `output`, `cache_read`, `cache_write`, `reasoning` | в токеновых метриках |
| `type` | `skill`, `plugin`, `mcp` | в метрике запусков |
| `name` | имя скила, плагина или MCP-сервера из ограниченного набора | в метрике запусков |
| `project`, `runtime`, `instance`, `job` | как раньше | всегда |

Ограничения:

- `name` никогда не принимает аргументы вызова, пути или произвольный текст.
- Пустое значение `subsession` не пишем. В Prometheus пустой лейбл равен его
  отсутствию, а в пути push-группы пустой сегмент создаёт лишний URL.
- Субсессия указывает своего корня в `session`. Непосредственный родитель для
  вложенности глубже одного уровня метриками не выражается — при необходимости
  это отдельная задача (трейсы).

## 2. Метрики

Две семьи с `session`. Остальные — агрегаты без неё.

### 2.1. Сессионные метрики

| Метрика | Тип | Лейблы |
|---|---|---|
| `agent_session_tokens_total` | counter | `session`, `subsession` (опц.), `kind`, `project`, `runtime` |
| `agent_session_cost_usd_total` | counter (опц.) | `session`, `subsession` (опц.), `project`, `runtime` |
| `agent_session_invocations_total` | counter | `session`, `subsession` (опц.), `type`, `name`, `project`, `runtime` |

### 2.2. Агрегаты без session (для трендов и алертов по проектам)

| Метрика | Тип | Лейблы |
|---|---|---|
| `agent_tokens_total` | counter | `kind`, `project`, `runtime`, `instance` |
| `agent_invocations_total` | counter | `type`, `name`, `project`, `runtime`, `instance` |
| `agent_context_max_tokens` | gauge | `project`, `runtime`, `instance` |
| `agent_run_duration_seconds` | gauge | `project`, `runtime`, `instance` |

Из экспорта уходят: `agent_tool_calls_total`, `agent_skill_calls_total`,
`agent_file_edits_total`, `agent_permission_decisions_total`,
`agent_tool_duration_seconds_total` — либо переезжают в агрегаты, либо
перестают нести `session`.

## 3. Push-группы

- Группа основной сессии:
  `/metrics/job/<job>/instance/<host>/session/<id>/project/<name>/runtime/<rt>`
- Группа субсессии:
  `/metrics/job/<job>/instance/<host>/session/<root_id>/subsession/<id>/project/<name>/runtime/<rt>`
- В `integrations/common/metrics-endpoint.mjs` добавить DELETE. Группа удаляется при
  завершении сессии или после idle-интервала, чтобы завершённые серии не
  продолжали скрейпиться.

## 4. Правки по компонентам

### 4.1. Общий core — `integrations/common/session-aggregator.mjs`

- В state хранить `rootSessionID`: для основной сессии равен `sessionID`, для
  субсессии — корень, полученный подъёмом по `parentSessionID` из `sessionMeta`.
- `snapshot()` возвращает `rootSessionID` и признак субсессии.

### 4.2. Рендер лейблов — `integrations/common/event-metrics.mjs` (90–98)

```js
const labels = {
  ...config.labels,
  runtime: config.runtime,
  session: state.rootSessionID,   // корень
  project: state.projectLabel,
};
if (state.isSubsession) labels.subsession = state.sessionID;
```

- Убрать `parent_session`.
- Ограничить состав метрик до списка из раздела 2.

### 4.3. Push metrics — `integrations/common/metrics-endpoint.mjs`

- Путь группы строится по новой схеме: `/session/<id>` всегда,
  `/subsession/<id>` только для субсессии.
- Добавить метод `deleteGroup(labels)` и вызывать его при `session.deleted`
  и по idle-таймеру.

### 4.4. Claude Code — `integrations/claude-code/push-metrics.mjs`

- `labelsFor` (226–242): `session` = id корневой сессии, `subsession` — id
  субсессии из `subagents/agent-*.jsonl` (например, имя файла без расширения).
- Субагенты больше не сливаются с основной сессией и не объединяются «по типу
  агента» в одной сессионной метрике. Каждый субагент публикуется отдельной
  группой.

### 4.5. Python-анализаторы — `integrations/common/agent_metrics.py` (28–44)

- В `push_summary` лейблы `session` и `subsession` вместо прежнего `session`
  в URL и теле. Путь группы — по новой схеме.

### 4.6. Дашборд — `dashboards/agent-run-cost.json`

- Переменные `session`, `parent_session` → `session`, `subsession`.
- Группировка `sum by (parent_session)` → `sum by (session)`.
- Панели по субсессиям: `sum by (session, subsession) ({subsession!=""})`.

### 4.7. Алерты — `alerts/vmalert.yml`

- Существующие правила `sum by (instance, user)` не зависят от `session`,
  правок не требуют.
- Добавить правила на сессионных метриках:
  - превышение бюджета токенов сессии;
  - субсессия, стоящая больше порога или доли от общей суммы;
  - скил, запущенный больше N раз в одной сессии.

### 4.8. README

- Обновить секции «Metrics reference», «именно сессии» и «Migrating»:
  описать `session`/`subsession`, удаление групп и отказ от `slot`-подхода.

## 5. Запросы

- Токены на всю сессию с субсессиями: `sum by (session) (agent_session_tokens_total)`
- Только основной агент: `sum by (session) (agent_session_tokens_total{subsession=""})`
- По субсессиям: `sum by (session, subsession) (agent_session_tokens_total{subsession!=""})`
- Запуски скила основным или сабагентом:
  `sum by (session, subsession) (agent_session_invocations_total{type="skill", name="x"})`

## 6. Сдерживание кардинальности

- Только два семейства метрик с `session`; остальное агрегировано без него.
- DELETE групп при завершении или idle.
- Лимиты VM: `-storage.maxHourlySeries`, `-storage.maxDailySeries`.
- Мониторинг роста: `sum(increase(vm_new_timeseries_created_total[24h]))`.

## 7. Миграция

1. Выкатить код с новыми лейблами и DELETE-логикой.
2. Обновить дашборд и алерты.
3. Удалить старые серии с `parent_session` и с `session` в URL через
   `/api/v1/admin/tsdb/delete_series`, предварительно сделав экспорт.
4. Удалить замороженные push-группы по старой схеме.

## 8. Что сессионные метрики не покрывают

Точный порядок вызовов, повторы вида A-B-A, длительность отдельного вызова и
вложенность глубже одного уровня. Для этого отдельно рассматриваются OTel
трейсы (VictoriaTraces) или события в VictoriaLogs.
