# Снижение кардинальности метрик agent-run-metrics

Документ фиксирует проблему роста кардинальности series в VictoriaMetrics,
вызванную уникальными сессионными id в лейблах, и рекомендации по её решению.
Анализ проведён 2026-12-18 по коду на ветке `main`.

---

## 1. Суть проблемы

Все live-серии попадают в VictoriaMetrics с помощью двух неограниченных
лейбл-размерностей — `session` и `parent_session`, значения которых — сырые UUID
сессий хоста. Число серий растёт линейно с числом реальных сессий и никогда не
сокращается. Ниже — как это работает сейчас, почему так вышло и к чему приводит.

## 1.1. Как устроен поток данных сейчас

### Откуда берутся session id

Идентичность сессий задаёт хост, а не плагин:

- **OpenCode** выдаёт уникальный session id на каждую сессию — и на основную, и
  на каждую субсессию: «OpenCode runs a subagent in its own session»
  (README). То есть каждая субсессия — это отдельная сессия со своим id.
- **Claude Code** — session id берётся из `input.session_id` хуков
  (`push-metrics.mjs:415`); он же задаёт путь транскрипта.
- Python-анализаторы берут id из локальной БД/транскрипта как аргумент
  `--session` или «последняя сессия».

Плагин не может сгенерировать id осмысленнее: это единственный надёжный ключ,
который даёт хост, чтобы отличать параллельные сессии и сопоставлять им работу.

### OpenCode-плагин (realtime, главный драйвер)

`integrations/opencode/plugin.js` слушает события хоста и нормализует их:

1. `session.created` / `session.updated` (и `session.get` для сессий, созданных
   до старта плагина) → карта `sessionMeta: sessionID → {parentSessionID,
   agentName}` (`plugin.js:70-103`). Субсессия опознаётся по `parentID`.
2. События (`tool.finished`, `message.usage`, `permission.decided`,
   `file.edited`) собираются с полями `sessionID`, `project`,
   `parentSessionID`, `agentName`, `time`.
3. `createSessionAggregator` хранит состояние на ключ `[project.key,
   sessionID]` (`session-aggregator.mjs`), накапливает токены по 5 kinds,
   инструменты, скиллы, правки, permissions, `contextMax`. `startedAt` —
   время первого события.
4. `createEventMetrics` отдаёт доставку: один активный HTTP-запрос на сессию,
   15-секундный throttle, trailing-запрос при изменении, flush на idle
   (`event-metrics.mjs`).

**Здесь в лейблы попадают сырые id.** При каждом push
(`event-metrics.mjs:90-98`):

```js
const labels = {
  ...config.labels,
  runtime: config.runtime,
  session: state.sessionID,              // ← сырой UUID сессии (и main, и субсессии)
  project: state.projectLabel,
  parent_session: snapshot.parentSessionID || state.sessionID,  // ← сырой UUID владельца
};
```

Дальше `metrics-endpoint.mjs:3-10` строит URL push-группы, клея **каждую
label-пару** сегментом пути:

```
POST /metrics/job/<job>/instance/<hostname>/session/<uuid>/parent_session/<uuid>/project/<name>/runtime/<runtime>
```

а тело запроса — Prometheus text format, где те же лейблы повторяются на каждой
метрике. Одна сессия = одна группа = набор серий, определённый этим label-set'ом.

### Claude Code hook (realtime)

`integrations/claude-code/push-metrics.mjs:226-242` — `labelsFor`:

```js
if (sessionID) labels.session = String(sessionID);        // полный id, никогда не усекается
if (sessionID) labels.parent_session = String(sessionID); // владелец — сама сессия
```

Субсессии читаются из `<sid>/subagents/agent-*.jsonl` и объединяются «по типу
агента» (`push-metrics.mjs:313-327`) — но серии субсессий несут **лейблы
родительской сессии** (`session` и `parent_session` = id родителя). Клиент снова
отправляет POST на группу с путём, включающим `/session/<sid>`.

### Python-анализаторы (ручные, но те же лейблы)

`integrations/common/agent_metrics.py:28-44` — `push_summary`:

```python
base = f'session="{esc(sid)}"' + "".join(...)
...
url = f"{metrics_endpoint}/metrics/job/agent/instance/{hostname}/session/{esc(sid)}"
```

session id попадает **дважды**: в label-строку каждой метрики (`agent_session_*`,
`agent_edit_to_gate_seconds`) и в URL группы. Раз выполненный анализ оставляет
группу навсегда.

## 1.2. Почему используются уникальные session id

Это осознанный выбор дизайна, зафиксированный в коде и README:

1. **Разделение параллельных сессий.** «Parallel sessions are separated, not
   merged: every live series carries `session` (the full session id) …
   so two concurrent runs on one host get their own grouping keys» (README);
   «Per-run identity: parallel sessions on one host must not share a grouping
   key» (`push-metrics.mjs:214-215`). Хост может выполнять несколько агентов
   одновременно на одной машине — без id они слились бы в одну серию и
   счётчики перемешались.
2. **Полный id, не усечённый.** «full id, never truncated»
   (`push-metrics.mjs:235`) — чтобы нельзя было «случайно» склеить две сессии с
   одинаковым префиксом.
3. **Сборка работы субсессий под владельцем.** Субсессия живёт в собственной
   сессии, поэтому «в owner» дублируется в `parent_session`; «`sum by
   (parent_session)` therefore collects the work of a session together with
   its subagents» (README). Дашборд строит переменные и панели вокруг
   `session`/`parent_session` (`dashboards/agent-run-cost.json:99-121`, запросы
   421/470/519).
4. **Сопоставление с реальным run.** В ручных отчётах `agent_session_*` и
   `agent_edit_to_gate_seconds` должны связаться с конкретным run — для этого
   `session="<sid>"` в анализируемых метриках.

Проблема в том, что «идеальная идентичность» каждого запуска прямо легла в
лейблы метрик и попала в долговременное хранилище — где cardinality является
первопричиной нагрузки.

## 1.3. Сколько серий создаёт одна сессия

Серия — одна уникальная комбинация `{имя метрики + весь label-set}`. Одна
основная сессия (с ~10 инструментами) даёт:

```
agent_tokens_total                 × 5 kinds
agent_tool_calls_total             × N tools
agent_skill_calls_total            × N skills
agent_file_edits_total             × 2 (added/deleted)
agent_permission_decisions_total   × 2 (allow/deny)
agent_tool_duration_seconds_total  × N tools
agent_context_max_tokens           × 1 gauge
agent_run_duration_seconds         × 1 gauge
→ ~20–25 series на main-сессию
```

Каждая субсессия добавляет `agent_subagent_tokens_total` × 5 kinds и др., итого
~10 series. Итого каждый реальный запуск агента — это ~20–50 новых серий в VM, и
все они навсегда.

Оценка роста на один хост (пример: 5 main-сессий/час, каждая с 2 субсессиями):

```
5 × 25 + 10 × 12 ≈ 245 series/час
≈ 5 900 series/день
≈ 177 000 series/мес (retention 30 дней)
```

При 2–3 рабочих хостах и активном использовании агентов это ~0,5 млн серий.
Кардинальность растёт вместе с количеством сессий — это ожидаемое поведение при
текущей схеме лейблов.

## 1.4. К чему это приводит в VictoriaMetrics

- **Растёт индекс и потребление памяти.** Каждая серия представлена записями в
  per-метрик индексе (inverted index по label/value), TSID-отображениях и
  кэшах. 10⁵–10⁶ серий даже с редкими сэмплами ощутимо увеличивают footprint и
  время label-matching в каждом запросе.
- **Запросы деградируют.** `label_values(..., session)` и фильтры по
  `session=~"$session"` на дашборде проходят по тысячам значений; любая
  группировка без агрегации (например, `sum by (session)`) порождает огромные
  результаты.
- **Обилие «разреженных» серий.** Каждая сессия пушится по 15-секундному
  троттлу и живёт часы или дни. Много коротких/редких серий гоняют мелкие
  чанки — хранилище хранит в основном хвост маргинальных данных.
- **Серии не деактивируются.** vmagent скрейпит push-группы каждые 15 с и
  видит все группы, включая завершённые. Пока группа существует, серия «жива»
  и продолжает учитываться в cardinality.

## 1.5. Почему кардинальность не уходит сама

1. Лейблы `session`/`parent_session` — значения прямо из session id, никак не
   ограничены (README: «full id, never truncated»).
2. Push-группы **никогда не удаляются**: в
   `integrations/common/metrics-endpoint.mjs` есть только POST, DELETE не вызывается
   ни для idle, ни для finished сессии. Всякая сессия оставляет постоянную группу
   (а значит и вечную серию в VM) даже после завершения.
3. Один push **заменяет** всю группу (path включает label-пары), поэтому новая
   серия не «перетирает» старую: каждая сессия добавляет свои, и ни при каких
   условиях две разные сессии не совпадут по лейблам (сами id уникальны).

## 1.6. Источники (все три проблемны)

| Источник | Файлы | Лейблы с id | Volume |
|---|---|---|---|
| OpenCode-плагин (realtime) | `integrations/opencode/plugin.js`, `event-metrics.mjs:90-98` | `session`, `parent_session` | высокий — главный драйвер |
| Claude Code hook (realtime) | `integrations/claude-code/push-metrics.mjs:226-242` (`labelsFor`) | `session`, `parent_session` | высокий при использовании Claude Code |
| Python-анализаторы | `integrations/common/agent_metrics.py:28-44`, `run_timeline.py`, `session_timeline.py` | `session` в body и в URL группы (`/session/<sid>`) | низкий (ручной запуск), но те же лейблы: `agent_session_*`, `agent_edit_to_gate_seconds` |

Дашборд и политики, которые потребляют лейблы:

- `dashboards/agent-run-cost.json:99-121` — template-переменные `session`,
  `parent_session`; запросы: 168, 421, 470, 519 (группировка по `parent_session`).
- `alerts/vmalert.yml:10` — агрегирует `sum by (instance, user)`, `session` не
  использует → правок не требует.
- `deploy/vmagent.yml` — `honor_labels: true`, лейблы группы доходят до VM как есть.

Дополнительно: если политики алертинга или другие дашборды начнут группировать
по `session` (типичный запрос «какая сессия сожгла больше всего токенов»), урон
от кардинальности проявится и в запросах — медленные label matching и огромные
результаты агрегаций.

---

## 2. Идея решения (целевой дизайн)

Заменить неограниченные `session`/`parent_session` на ограниченные атрибуты
**времени старта** и **порядкового номера**:

1. **Main-сессии** — повторяющийся `slot`, выводимый из дня недели и часа
   старта: `slot="Wed-14"`. Множество значений ограничено 7×24 = 168 на
   комбинацию `(instance, job, runtime, project)`.

2. **Субсессии** — порядковый номер `subagent="1..N"` в рамках владеющей
   main-сессии. Счётчик сбрасывается на новую основную сессию, поэтому число
   значений ограничено числом субсессий в одном run (на практике десятки).

3. **Убрать** из export-лейблов `session` и `parent_session`.

Итоговый набор лейблов live-серий:

```
main:      { runtime, project, slot }
subagent:  { runtime, project, slot, agent, subagent }
```

Слот main-сессии = слот её первой субсессии (субсессия наследует слот владельца),
поэтому группировка «владелец + его субсессии» (в README это делал
`sum by (parent_session)`) сохраняется через `sum by (slot)`.

### Свойства целевой схемы

**Что улучшается:**

- Жёсткая верхняя граница: ≤ 168 × (1 + Σ семейств × значений kind/tool/skill) ×
  (1 + субсессии на run) на `(instance, project, runtime)` — вместо роста,
  пропорционального числу сессий.
- Push-группы остаются персистентными, но их число ограничено сверху, так
  что «вечные» группы больше не источник роста.
- Счётчики (`agent_tokens_total` и др.) сохраняют смысл: merged-серия монотонна
  внутри run, `increase()` по слоту осмыслен.
- Проекции для дашборда и алертов не меняются по сути: «кто владеет работой»
  группируется по `slot`.

**Ограничения и оговорки, которые надо принять и зафиксировать в README:**

1. Два реальных run в одном и том же (день недели, час) на одном
   `(instance, project, runtime)` **сливаются** в одну серию. Гарантия README
   «parallel sessions are separated» теряется для второго и последующих run в
   том же слоте.
2. Счётчик может «обнулиться» на границе недели: новый run в слоте `Wed-14`
   начинается с собственного cumulative, меньшего чем у прошлого run,
   `increase()` через эту границу поведёт себя неочевидно (нужно документировать;
   см. вариант B ниже как альтернативу без этого эффекта).
3. Гейджи (`agent_run_duration_seconds`, `agent_context_max_tokens`) в
   слитой серии показывают значение последнего run слота.
4. Теряется возможность привязать серию к конкретному session id для отладки.

---

## 3. Рекомендуемый план реализации

Правки ложатся на уже существующие модули, архитектура (общий core + адаптеры)
не меняется.

### 3.1. Общий core — `integrations/common/session-aggregator.mjs`

- В `ensureState`/`apply` вычислять `startedSlot` из `startedAt` (время первого
  события сессии) — функция `formatSlot(ts)` → `"Wed-14"`.
- Хранить слот на state; для субсессии слот наследовать от владельца: lookup
  `slotFor(state.project.key, state.parentSessionID)` по state родителя в том же
  агрегаторе (родитель активно пушится, его state жив; при eviction — fallback на
  собственный слот).
- Добавить счётчик субсессий `Map(parentKey → index)`, инкремент при первом
  событии субсессии с известным `parentSessionID`; сброс происходит естественно —
  карта растёт не быстрее родительских сессий и чистится по размеру.
- `snapshot()` возвращает `slot`, `parentSlot`, `subagentIndex`.

### 3.2. Рендер лейблов — `integrations/common/event-metrics.mjs:90-98`

- Убрать `session`/`parent_session`, добавить `slot`, `parent_slot`, а для
  субсессии — `subagent` (из snapshot) и `agent`.

### 3.3. Рендер текста — `integrations/common/prometheus.mjs`

- Субсессионные семейства (`agent_subagent_tokens_total` и др.) уже получают
  `agent=`; добавить в их label set `subagent=` из базовых лейблов.

### 3.4. Claude Code — `integrations/claude-code/push-metrics.mjs:226-238`

- `labelsFor`: `slot` по времени транскрипта/первого ивента вместо `session`/
  `parent_session`; `subagent` из индекса файла `agent-<id>.jsonl` или порядкового
  номера в папке `subagents/`.

### 3.5. Анализаторы — `integrations/common/agent_metrics.py:28-44`

- В `push_summary` и в `run_timeline.py`/`session_timeline.py`: `slot` вместо
  `session="<sid>"`, групповой URL без `/session/<sid>`; `gate` в
  `agent_edit_to_gate_seconds` заменить на порядковый номер/время в минутах от
  старта — он тоже время, но по сути низковой объём, можно оставить.

### 3.6. Дашборд — `dashboards/agent-run-cost.json`

- Template-переменные `session`/`parent_session` → `slot`; запросы 421/470/519
  группируют `sum by (slot)`, подстановки `$session`/`$parent_session` → `$slot`.

### 3.7. README

- Обновить секцию «Metrics reference» (лейблы `slot`, `subagent`, `parent_slot`),
  секцию «именно сессии» и раздел «Migrating» — новый групповой key меняет path
  push-пути, старые группы останутся замороженными сериями (та же процедура
  миграции, что описана для `parent_session`: перечислить и DELETE по
  `session`/`parent_session` сегментам).

### 3.8. Тесты и артефакты

- Обновить: `tests/session-aggregator.test.mjs`, `tests/event-metrics.test.mjs`,
  `tests/prometheus.test.mjs`, `tests/opencode-v1.test.mjs`,
  `tests/claude-code.test.mjs`, `tests/config.test.mjs` (reserved labels).
- `npm run build` (esbuild, воспроизводит `dist/`) и `npm run check:artifacts`
  (регенерация без diff), `npm test` (`node --test tests/*.test.mjs`).

---

## 4. Варианты и trade-offs

### A. Слот `WD-HH` (рекомендуемый, он же предложенный в задаче)

- Плюс: строгая граница 168 значений, максимый выигрыш.
- Минус: еженедельный «reset» счётчиков, слияние параллельных сессий в один час.
- Сложность: средняя.

### B. Слот по ISO-неделе `2026-W51-14` (альтернатива)

- Плюс: без еженедельного обнуления (кумулятивная монотонность через недели),
  сохраняет осмысленность `increase()` на длинных окнах.
- Минус: множество значений растёт с ретеншном (~120–168 за 30 дней на
  `(instance, project, runtime)`), т.е. ограничено, но не жёстко.
- Подходит как компромисс, если важна корректность `increase()` на недельных
  окнах.

### C. Слот + короткий индекс параллельности

- Внутри текущего часа различать параллельные сессии индексами, сбрасывать индекс
  каждый час.
- Плюс: сохраняет разделение параллельных сессий в один час.
- Минус: заметно сложнее (персистентность счётчика между процессами/перезапусками,
  семантика «какой индекс у какого run»), выигрыш по кардинальности всё равно
  определяется одним часом. Не рекомендуется как первый шаг.

### D. Оставить сырые id, но решать «вечность» серий

- Удалять push-группу при idle (DELETE) и/или ограничивать retention.
- Плюс: нулевая смена контракта лейблов.
- Минус: не убирает рост с числом сессий — серии исторические всё равно остаются,
  объём линейно растёт. Можно делать дополнительно к A/B, но не вместо.

**Рекомендация:** вариант A как основной (соответствует постановке задачи), с
документированием ограничений; вариант B — если требуется монотонность
`increase()` неделя к неделе. Вариант D — как отдельная небольшая правка
(DELETE группы на idle) независимо от выбора A/B.

---

## 5. Непроверенные места и риски

- Точно не проверял, есть ли у OpenCode V1 `session.get` поле времени создания
  сессии (это повлияло бы на точность слота при старте плагина в середине
  сессии). Сейчас слот предлагается брать от первого события, что валидно, но
  даёт час запуска плагина, а не сессии, если плагин поднят позже.
- Сброс счётчика субсессий при перезапуске плагина: субсессии после рестарта
  получат номера с 1 заново и сольются с прежними сериями владельца. Принято как
  обоснованный риск (в рамках семантики слитых серий).
- Оценки числа series на сессию — аппроксимация, зависят от набора инструментов и
  количества субсессий в run.
