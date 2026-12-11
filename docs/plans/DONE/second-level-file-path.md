# ТЗ: BrowseDialog — плашки подпапок второго уровня

**Версия:** 1.0 (самодостаточное)
**Статус:** готово к реализации
**Область:** backend (`projectController`, `projectService`, `projectRoutes` — расширение `top-level-dirs`), frontend (`browse-dialog`, `apiGateway`)
**Оценка:** ~2.5–3 часа

---

## 1. Цель

`BrowseDialog` в PROJECT mode сейчас позволяет **сузить** список файлов **папками первого уровня** (корневые папки проекта: `server`, `frontend`, `docs` — плашки над строкой «Filter files»). Для **глубоких** проектов (monorepo, `packages/*/src/...`) этого **недостаточно** — после выбора `server/` остаётся **100+** файлов (все подпапки `src/`, `tests/`, `config/` смешаны).

**Добавить второй уровень:** когда пользователь выбрал **одну** папку **первого** уровня — под строкой «Filter files» **появляются** плашки **непосредственных** подпапок этой папки. Пользователь может выбрать **одну/несколько** → список файлов **сужается** до выбранных подпапок (+ filter по имени/пути).

---

## 2. Цель и границы

### 2.1. Что делаем

**UI в `BrowseDialog`:**
```
[All] [server] [frontend] [docs]              ← 1-й уровень (как сейчас)
[Filter files: _______________________]
[All] [src] [tests] [config]                  ← 2-й уровень (только если одна папка 1-го уровня выбрана)
[список файлов (в выбранных папках 2-го уровня)]
```

**Логика:**
- **0** папок 1-го уровня выбрано (или «All») → 2-й уровень **скрыт** → все файлы (как сейчас).
- **1** папка 1-го уровня выбрана → 2-й уровень **показан** (плашки **непосредственных** подпапок выбранной папки).
- **>1** папок 1-го уровня выбрано → 2-й уровень **скрыт** (фильтрация только по 1-му + filter, как сейчас). Пользователь должен **сузить** до **одной** папки, чтобы увидеть 2-й уровень.
- **Подпапок нет** (папка содержит только файлы) → 2-й уровень **не показывается** (только 1-й + filter).
- **Выбор подпапок** (`selectedSubDirs`) — **сбрасывается** при **изменении** `selectedDirs` (новые подпапки → старые нерелевантны).
- **«All» на 2-м уровне** — **сбрасывает** `selectedSubDirs` (все подпапки → как «не выбрано»). **Не** трогает `selectedDirs` (1-й уровень).
- **Фильтрация файлов:** файл проходит, если:
  1. `selectedDirs.size === 0` **или** `topDir ∈ selectedDirs` (1-й уровень, как сейчас).
  2. `selectedSubDirs.size === 0` **или** `secondSegment ∈ selectedSubDirs` (2-й уровень; только для файлов, где `path.split('/').length >= 2`).

### 2.2. Что НЕ входит в scope

- **Третий и глубже уровни** — не делаем (только 2 уровня; если понадобится — отдельный трек).
- **Рекурсивные подпапки** — только **непосредственные** дети (1 уровень, не `src/auth/jwt/...`).
- **Persist `selectedSubDirs`** — **не** сохраняется в `localStorage` (сбрасывается при смене `selectedDirs`; при переоткрытии диалога — **пусто**, как и после смены 1-го уровня).
- **Backend — переиспользуем** существующий endpoint `GET /api/projects/:id/top-level-dirs` (расширяем **параметром** `?parent=<dir>`). **Новый** endpoint **не** создаём.
- **`ProjectPanel`** — **не** трогаем (2-й уровень — **только** в `BrowseDialog`).
- **Research mode** — **не** трогаем.

---

## 3. Backend

### 3.1. Расширение `GET /api/projects/:id/top-level-dirs?parent=<dir>`

**Сейчас:** `GET /api/projects/:id/top-level-dirs` → `{ dirs: [...] }` — **все** непосредственные дети `projectPath`.

**Расширение:** добавить **optional** query-параметр `parent`:
- **Без** `parent` (или `parent === ''`) → **как сейчас** — дети `projectPath` (1-й уровень).
- **С** `parent` (например, `?parent=server`) → **дети** `projectPath/server` (2-й уровень).

**Контракт ответа:** **тот же** `{ dirs: [...] }` — только другого уровня.

**Валидация:**
- `parent` **пустой** → 1-й уровень.
- `parent` **не** пустой → **traversal-check**: `parent` **не** должен **выходить** за `projectPath` (`..`, абсолютные пути). **Если** traversal → **400** `{ error: 'Path traversal detected' }`.
- `parent` **не** существует **в** `projectPath` → **400** `{ error: 'Parent directory not found' }`.

### 3.2. `projectService.listTopLevelDirs` — расширить сигнатуру

**Сейчас:**
```js
export function listTopLevelDirs(projectId) { ... }
```

**Стало:**
```js
export function listTopLevelDirs(projectId, parent = null) { ... }
```

**Логика:**
1. **`projectRepo.getProject(projectId)`** — 404 если нет.
2. **`getContextBaseDirStatus()`** — 400 если не OK.
3. **`absProjectDir`** = `path.resolve(baseStatus.path, project.path)` — 400 если не существует / не директория.
4. **Если `parent`** — **валидация traversal + существование**:
   ```js
   const normalizedParent = path.posix.normalize(String(parent).split(path.sep).join('/'));
   if (normalizedParent.startsWith('../') || normalizedParent === '..' || path.isAbsolute(normalizedParent)) {
       return { status: 400, body: { error: 'Path traversal detected' } };
   }
   const absParentDir = path.resolve(absProjectDir, normalizedParent);
   if (!absParentDir.startsWith(absProjectDir + path.sep)) {
       return { status: 400, body: { error: 'Path traversal detected' } };
   }
   if (!fs.existsSync(absParentDir) || !fs.statSync(absParentDir).isDirectory()) {
       return { status: 400, body: { error: 'Parent directory not found' } };
   }
   ```
5. **`targetDir`** = `parent ? absParentDir : absProjectDir`.
6. **`readdirSync`** — как сейчас, **с** `IGNORED_DIRS`.
7. **Return** — `{ status: 200, body: { dirs: [...] } }`.

**`IGNORED_DIRS`** — **уже** объявлен (node_modules, .git, dist, build, .next, __pycache__) — **переиспользуем**.

**Сортировка** — `localeCompare` (как сейчас).

### 3.3. `projectController.listTopLevelDirsHandler` — проброс `parent`

```js
export function listTopLevelDirsHandler(req, res) {
    try {
        const parent = typeof req.query.parent === 'string' && req.query.parent !== ''
            ? req.query.parent
            : null;
        const { status, body } = projectService.listTopLevelDirs(req.params.id, parent);
        return res.status(status).json(body);
    } catch (error) {
        console.error('Error in GET /api/projects/:id/top-level-dirs:', error);
        return res.status(500).json({ error: error.message });
    }
}
```

**`projectRoutes.js`** — **не** меняется (`router.get('/:id/top-level-dirs', listTopLevelDirsHandler)` уже есть — query-параметр `parent` **пробрасывается** через `req.query`).

### 3.4. Тесты (backend)

1. **Без `parent`** → 200 `{ dirs: ['docs', 'frontend', 'server'] }` (дети `projectPath`).
2. **`?parent=server`** → 200 `{ dirs: ['src', 'tests'] }` (дети `projectPath/server`).
3. **`?parent=server`** — `node_modules` **внутри** `server/` **игнорируется**.
4. **`?parent=../../etc`** → 400 `Path traversal detected`.
5. **`?parent=nonexistent`** → 400 `Parent directory not found`.
6. **`?parent=`** (пустой) → 200 (как без `parent` — 1-й уровень).
7. **`?parent=server`** — `server/` **не** существует → 400 `Parent directory not found`.

---

## 4. Frontend

### 4.1. `apiGateway.projectsApi.listTopLevelDirs` — `parent` параметр

```ts
listTopLevelDirs(projectId: string, parent: string | null = null) {
  const qs = parent ? `?parent=${encodeURIComponent(parent)}` : '';
  return request<{ dirs: string[] }>('GET', `/api/projects/${projectId}/top-level-dirs${qs}`);
}
```

**Обратная совместимость:** вызов **без** `parent` (как сейчас) → 1-й уровень. ✅

### 4.2. `BrowseDialog` — state + логика

**Новые state:**
```tsx
const [subDirs, setSubDirs] = useState<string[]>([]);
const [selectedSubDirs, setSelectedSubDirs] = useState<Set<string>>(new Set());
```

**`useEffect` на `selectedDirs`** — загрузка `subDirs`:
```tsx
useEffect(() => {
  // 2-й уровень — только если выбрана РОВНО одна папка 1-го уровня
  if (selectedDirs.size !== 1) {
    setSubDirs([]);
    setSelectedSubDirs(new Set());
    return;
  }
  const topDir = [...selectedDirs][0];
  let cancelled = false;
  apiGateway.projects
    .listTopLevelDirs(currentProjectId!, topDir)
    .then((res) => {
      if (cancelled) return;
      setSubDirs(res?.dirs ?? []);
      setSelectedSubDirs(new Set());   // сброс при смене 1-го уровня
    })
    .catch(() => {
      if (cancelled) return;
      setSubDirs([]);
      setSelectedSubDirs(new Set());
    });
  return () => { cancelled = true; };
}, [selectedDirs, currentProjectId]);
```

**Почему `cancelled`:** защита от race condition (быстрая смена 1-го уровня).

**Почему сброс `selectedSubDirs`:** при выборе **другой** папки 1-го уровня — подпапки **другие** (старые нерелевантны).

**`toggleSubDir`:**
```tsx
const toggleSubDir = (dir: string) => {
  setSelectedSubDirs((prev) => {
    const next = new Set(prev);
    if (next.has(dir)) next.delete(dir);
    else next.add(dir);
    return next;
  });
};
const selectAllSubDirs = () => setSelectedSubDirs(new Set());
```

**`visibleFiles` — двухуровневая фильтрация:**
```tsx
const visibleFiles = browseFiles.filter((f) => {
  // 1-й уровень
  if (selectedDirs.size > 0) {
    const topDir = f.path.split('/')[0];
    if (!selectedDirs.has(topDir)) return false;
  }
  // 2-й уровень (только если выбран 1-й уровень + есть выбранные подпапки)
  if (selectedSubDirs.size > 0) {
    const parts = f.path.split('/');
    if (parts.length < 2) return false;   // файл в корне 1-го уровня — не проходит фильтр 2-го
    if (!selectedSubDirs.has(parts[1])) return false;
  }
  return true;
});
```

**Порядок секций:** 1-й уровень → Filter → 2-й уровень → список.

### 4.3. `BrowseDialog` — рендер плашек 2-го уровня

**После строки Filter, перед списком:**
```tsx
{subDirs.length > 0 && (
  <div className="flex flex-wrap gap-1.5 mb-2">
    <button
      type="button"
      onClick={selectAllSubDirs}
      className={cn(
        'px-2.5 py-1 rounded-md text-xs font-medium border transition-colors',
        selectedSubDirs.size === 0
          ? 'bg-primary/15 border-primary/40 text-primary'
          : 'border-border text-muted-foreground hover:bg-accent',
      )}
    >
      All
    </button>
    {subDirs.map((d) => (
      <button
        key={d}
        type="button"
        onClick={() => toggleSubDir(d)}
        className={cn(
          'px-2.5 py-1 rounded-md text-xs font-medium border transition-colors',
          selectedSubDirs.has(d)
            ? 'bg-primary/15 border-primary/40 text-primary'
            : 'border-border text-muted-foreground hover:bg-accent',
        )}
        aria-pressed={selectedSubDirs.has(d)}
      >
        {d}
      </button>
    ))}
  </div>
)}
```

**Стиль** — **тот же**, что 1-й уровень (`bg-primary/15 border-primary/40 text-primary` при выборе). ✅

**Empty state** — `subDirs.length === 0` → плашки **не** рендерятся (только 1-й + filter). ✅

**Counter в футере** — обновить (опционально):
```tsx
<span className="text-xs text-muted-foreground">
  {visibleFiles.length} files{selected.size > 0 ? `, selected: ${selected.size}` : ''}
  {selectedDirs.size > 0 && ` (в ${selectedDirs.size} папк${selectedDirs.size === 1 ? 'е' : 'ах'}${selectedSubDirs.size > 0 ? `, в ${selectedSubDirs.size} подпапк${selectedSubDirs.size === 1 ? 'е' : 'ах'}` : ''})`}
</span>
```

### 4.4. Поведение (крайние случаи)

| Кейс | Решение |
|---|---|
| `selectedDirs.size === 0` | `subDirs = []`, `selectedSubDirs = new Set()`, плашки 2-го **не** рендерятся |
| `selectedDirs.size === 1` — подпапок **нет** | `subDirs = []`, плашки 2-го **не** рендерятся (только 1-й + filter) |
| `selectedDirs.size === 1` — подпапки **есть** | плашки 2-го **есть**; `selectedSubDirs = new Set()` (сброшено) |
| `selectedDirs.size > 1` | `subDirs = []`, `selectedSubDirs = new Set()`, плашки 2-го **не** рендерятся |
| **Смена** 1-го уровня (была `server`, стала `frontend`) | `useEffect` → загрузка **новых** подпапок, `selectedSubDirs = new Set()` |
| **Снятие** выбора 1-го уровня (была `server`, стало пусто) | `subDirs = []`, `selectedSubDirs = new Set()` |
| **Ошибка** загрузки `subDirs` (404/400) | `subDirs = []`, `selectedSubDirs = new Set()` (fallback — только 1-й + filter) |
| **Race** (быстрая смена 1-го уровня) | `cancelled` flag — старый запрос **не** перезаписывает state |
| Файл **в корне** 1-го уровня (`server/index.js`, `parts.length === 1`) | `selectedSubDirs.size > 0` → **не** проходит фильтр 2-го (правильно — он не в подпапке) |

---

## 5. Тестирование

### 5.1. Backend

1. **Без `parent`** → 1-й уровень (существующий тест, регрессия).
2. **`?parent=server`** → 2-й уровень (`subdirs` внутри `server/`).
3. **`?parent=server`** — `node_modules` **внутри** `server/` **игнорируется**.
4. **`?parent=../../etc`** → 400 `Path traversal detected`.
5. **`?parent=nonexistent`** → 400 `Parent directory not found`.
6. **`?parent=`** (пустой) → 200 (1-й уровень).
7. **`?parent=server`** — `server/` не существует → 400.

### 5.2. Frontend

1. **`selectedDirs = {}`** → плашки 2-го **не** рендерятся.
2. **`selectedDirs = {server}`** → `listTopLevelDirs(projectId, 'server')` вызван → `subDirs = ['src', 'tests']` → плашки 2-го **есть**.
3. **`selectedDirs = {server}` → `{frontend}`** → `listTopLevelDirs(projectId, 'frontend')` вызван → `subDirs` **новые**, `selectedSubDirs` **сброшены**.
4. **`selectedDirs = {server, frontend}`** → `subDirs = []`, плашки 2-го **не** рендерятся.
5. **`selectedSubDirs = {src}`** → `visibleFiles` — только `server/src/*` (если `selectedDirs = {server}`).
6. **`selectedSubDirs = {}`** → все файлы 1-го уровня (как сейчас).
7. **«All» на 2-м уровне** → `selectedSubDirs = {}` (сброс), `selectedDirs` **не** меняется.
8. **Ошибка загрузки `subDirs`** → `subDirs = []`, плашки 2-го **не** рендерятся (fallback).

### 5.3. Сквозной ручной сценарий

1. **PROJECT mode** → «Browse project files» → плашки 1-го уровня (`server`, `frontend`, `docs`).
2. Клик `server` → под Filter **появились** плашки `src`, `tests`, `config`.
3. Клик `src` → список — только `server/src/*`.
4. Клик `tests` (дополнительно) → `server/src/*` + `server/tests/*`.
5. Клик «All» на 2-м уровне → все `server/*` (снова).
6. Клик `frontend` (в 1-м уровне) → 2-й уровень **обновился** (`components`, `hooks`, …), `selectedSubDirs` **сброшен**.
7. Клик `frontend` **ещё раз** (снять) → `selectedDirs = {}` → 2-й уровень **скрыт**, все файлы.
8. Клик `server` **+** `frontend` (два в 1-м) → 2-й уровень **скрыт** (только 1-й + filter).
9. Подпапок **нет** (выбрана папка только с файлами) → 2-й уровень **не** показан.

---

## 6. Файлы к изменению

**Backend:**
- `server/src/services/projectService.js` — `listTopLevelDirs(projectId, parent = null)`: traversal-check, `absParentDir`, `readdirSync(absParentDir)`, `IGNORED_DIRS`, сортировка. **Существующая сигнатура** (с `parent = null`) — обратная совместимость.
- `server/src/controllers/projectController.js` — `listTopLevelDirsHandler`: извлечь `req.query.parent` (строка, не пустая → передать; иначе `null`).
- **`projectRoutes.js`** — **не меняется** (query-параметр проходит через `req.query`).
- Тесты: `server/tests/routes/projectRoutes.topLevelDirs.test.js` — **добавить** кейсы 2–7 (2-й уровень, traversal, nonexistent, пустой, несуществующая папка).

**Frontend:**
- `frontend/src/lib/apiGateway.ts` — `projectsApi.listTopLevelDirs(projectId, parent = null)`: query `?parent=...`.
- `frontend/src/features/models/components/browse-dialog.tsx` — `subDirs` state, `selectedSubDirs` state, `useEffect` на `selectedDirs` (загрузка + сброс), `toggleSubDir`, `selectAllSubDirs`, `visibleFiles` (2-й уровень), рендер плашек 2-го уровня (после Filter, перед списком), обновлённый counter.
- Тесты: `frontend/src/features/models/components/browse-dialog.test.tsx` — **добавить** кейсы из §5.2 (2-й уровень: показ, сброс при смене 1-го, скрытие при >1, фильтрация, «All» 2-го, ошибка/пустой subDirs).

**Документация:**
- `README.md` — §PROJECT mode, **строка** про BrowseDialog: **«two-level directory chips (top-level + subdirectories of the selected top-level folder) for quick filtering»**.
- `docs/WORKLOG.md` — запись.

---

## 7. Порядок реализации

**Один PR** (~4 файла, ~2.5–3 часа):

1. **PR-1 (backend):** `projectService.listTopLevelDirs(projectId, parent)` — traversal + subdirs; `projectController` — `req.query.parent`; тесты. **Приёмка:** `?parent=server` → 200, `?parent=../..` → 400.
2. **PR-2 (frontend):** `apiGateway.listTopLevelDirs(projectId, parent)`; `BrowseDialog` — `subDirs`, `selectedSubDirs`, `useEffect`, `toggleSubDir`, `selectAllSubDirs`, `visibleFiles` (2-й уровень), рендер. **Приёмка:** §5.3 (сквозной).
3. **Тесты + docs** — в том же PR (или отдельным коммитом).

**Один коммит** — `feat(BrowseDialog): second-level directory chips` (или объединить с PR-1).

---

## 8. Принятые решения (сводка)

| # | Решение |
|---|---|
| 1 | **Вариант B** — 2-й уровень **только если** выбрана **ровно одна** папка 1-го уровня; **>1** → 2-й уровень **скрыт** |
| 2 | **Вариант B** — `selectedSubDirs` **сбрасывается** при **изменении** `selectedDirs` (не persist) |
| 3 | **Вариант A** — «All» на 2-м уровне **сбрасывает** `selectedSubDirs`, **не трогает** `selectedDirs` |
| 4 | **Вариант A** — только **непосредственные** подпапки (1 уровень, **не** рекурсивно) |
| 5 | **Вариант A** — нет подпапок → 2-й уровень **не** рендерится |
| 6 | Backend **переиспользует** `GET /api/projects/:id/top-level-dirs?parent=<dir>` (**не** новый endpoint) |
| 7 | Фильтрация файлов **двухуровневая** (`selectedDirs` + `selectedSubDirs`), **все** файлы без 2-го уровня — **как сейчас** (обратная совместимость) |

---

## 9. Оценка

| Блок | Время |
|---|---|
| Backend: `listTopLevelDirs` + `parent` (traversal, `absParentDir`), controller, тесты | **~45 минут** |
| Frontend: `apiGateway` + `BrowseDialog` (state, `useEffect`, `visibleFiles`, рендер) | **~1–1.5 часа** |
| Frontend тесты (6–8 кейсов) | **~30 минут** |
| README + WORKLOG | **~15 минут** |
| **Итого** | **~2.5–3 часа** |

---

## 10. Итог

**BrowseDialog** — **двухуровневый** фильтр:
- **1-й уровень** — корневые папки проекта (`server`, `frontend`, `docs`).
- **2-й уровень** — **непосредственные** подпапки **выбранной** папки 1-го уровня (`server` → `src`, `tests`, `config`).
- **Filter files** — по имени/пути **в рамках** выбранных (2-й уровень **сужает** 1-й).
- **Обратная совместимость:** без 2-го уровня — **как сейчас** (1-й + filter).

**~2.5–3 часа.** **Не** ломает существующее (`listTopLevelDirs` — с `parent = null` по умолчанию, `visibleFiles` — без 2-го уровня работает как раньше). **Выгода:** **высокая** для **глубоких** проектов (`server/src/auth/...` — 2 клика → точно). **UX** — **как** дерево, но **плашками** (без breadcrumbs — **по решению**).

**Готово к реализации.** Начинать с PR-1 (backend).