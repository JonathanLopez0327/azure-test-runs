# azure-testruns reporter en vivo — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reporters de Playwright y WebdriverIO que suben a Azure Test Plans cada resultado en vivo, con reintentos, corte por PAT inválido, archivo de pendientes y el comando `publish-pending`.

**Architecture:** Un núcleo independiente del framework (`LiveSession`) recibe eventos de prueba normalizados y se encarga de runs, resultados, cola, reintentos, corte y pendientes. Adaptadores delgados traducen la API de cada framework a esos eventos. WebdriverIO usa además un registro de runs en archivo compartido entre workers y un servicio de lanzador que cierra los runs.

**Tech Stack:** Lo existente (TypeScript ESM, vitest, `fetch`) + `@playwright/test` y `@wdio/reporter` como peerDependencies opcionales (solo tipos/clase base; devDependencies para pruebas).

**Spec:** `docs/superpowers/specs/2026-12-04-azure-testruns-reporter-design.md` (y el original `2026-12-04-azure-testruns-design.md` para lo no cambiado).

## Global Constraints

- Solo escribe en Azure si `AZURE_TESTRUNS=on`; sin ella, ni red ni archivos.
- PAT solo desde `AZURE_DEVOPS_PAT`; nunca en logs, errores ni archivos (tampoco en el archivo de pendientes).
- Ninguna excepción del reporter llega al framework; la corrida termina igual que sin el reporter.
- Corte: tras 401, 403 o 203/no-JSON, cero llamadas más a Azure en esa corrida; un solo aviso.
- Carpeta de pendientes: `azure-testruns-pending/` en el `cwd` de la suite; comando `npx azure-testruns publish-pending [--dir <carpeta>]`; borra cada archivo solo si todo subió.
- Varias pruebas del mismo caso en un run: un resultado; `Failed` si alguna falla; una línea por prueba en el comentario.
- Playwright: solo el último intento de cada prueba.
- Límites de texto: `comment` y `stackTrace` 1000, `errorMessage` 4000, con "…" (ya en `publish.ts`).
- Estados: passed→`Passed`, failed/broken/timedOut/interrupted→`Failed`, skipped→`NotExecuted`, otro→`Inconclusive`.
- Runtime deps: solo `@cucumber/gherkin` y `@cucumber/messages`; `@playwright/test` y `@wdio/reporter` como peerDependencies con `peerDependenciesMeta.optional: true`.
- Identificadores en inglés; mensajes, README y comentarios en español. Commits sin líneas de coautoría ni "Generated with".
- API REST 7.1. Nunca llamar a Azure real en pruebas.

## Review Focus

1. Azure caído toda la corrida (todas las llamadas 503) → la suite termina normal, todos los resultados van al archivo de pendientes y el resumen lo dice. *(Task 2)*
2. El PAT vence a mitad (llamadas OK y luego 401) → lo ya subido queda, el resto va a pendientes con el id del run, y `publish-pending` completa ese mismo run. *(Task 2 y Task 3)*
3. Azure no responde nunca (promesa colgada) → `finish` no espera más de `finishTimeoutMs` (60000 por defecto) y guarda lo pendiente. *(Task 2)*
4. Pruebas sin tags de vínculo (pruebas de API, escenarios sin `@TC`) → se ignoran sin llamar a Azure y se listan como "sin vínculo". *(Task 4)*
5. `azure-testruns.config.json` ausente o con JSON inválido con `AZURE_TESTRUNS=on` → aviso claro, modo pendientes; la suite no se ve afectada. *(Task 2 y Task 4)*

---

### Task 1: Piezas compartidas y nuevas llamadas a Azure

**Files:**
- Create: `src/core/result-fields.ts`, `src/core/screenshot.ts`
- Modify: `src/publish.ts` (usa `result-fields`), `src/allure/reader.ts` (usa `screenshot`), `src/azure/client.ts`, `src/azure/test-runs.ts`
- Test: `test/core/result-fields.test.ts`, `test/core/screenshot.test.ts`, `test/azure/client.test.ts`, `test/azure/test-runs.test.ts`

**Interfaces:**
- Produces:
  - `truncate(text: string, max: number): string` y `limitResultText(f: { errorMessage?: string; stackTrace?: string; comment?: string }): typeof f` en `result-fields.ts` (1000/1000/4000). `publish.ts` deja de tener su propia copia.
  - `safeScreenshot(root: string, source: string): string | undefined` en `screenshot.ts`, con el mismo comportamiento que el privado actual de `reader.ts` (que pasa a importarlo); acepta `source` absoluto **solo** si su realpath queda dentro de `root` (para Playwright, cuyas rutas son absolutas).
  - `isAuthFailure(error: unknown): boolean` en `client.ts`: `true` para `AzureError` con status 401, 403 o 203, y para el error de "no devolvió JSON".
  - `interface NewResult { testPointId: number; testCaseId: number; testCaseTitle: string; outcome: Outcome; startedDate: string; completedDate: string; durationInMs: number; errorMessage?: string; stackTrace?: string; comment?: string }`
  - `addResults(client: AzureClient, runId: number, results: NewResult[]): Promise<number[]>` — `POST test/Runs/{run}/results`, cuerpo array con `testPoint: { id: String(id) }`, `testCase: { id: String(id) }`, `testCaseTitle`, `state: 'Completed'` y los campos; devuelve los ids de `value[].id` en orden.
  - `createRun` acepta `pointIds` vacío y entonces **no** envía `pointIds` (run sin points).

- [ ] **Step 1: Pruebas que fallan:** `truncate('x'.repeat(5000), 1000).length === 1000` y termina en `…`; `safeScreenshot(root, '/abs/fuera.png')` → `undefined`; `safeScreenshot(root, <png absoluto dentro de root>)` → ruta; el reader sigue pasando sus pruebas; `isAuthFailure(new AzureError(401,…))`, 403 y 203 → `true`, 500 → `false`, `new Error('x')` → `false`; `addResults` envía el cuerpo indicado y devuelve `[11, 12]` para `{ value: [{id:11},{id:12}] }`; `createRun({ pointIds: [] , … })` no incluye `pointIds` en el cuerpo.
- [ ] **Step 2:** `npx vitest run` → FAIL en las nuevas.
- [ ] **Step 3:** Implementar y mover `truncate`/`safeScreenshot` sin cambiar el comportamiento de `publish` ni de `reader`.
- [ ] **Step 4:** `npx vitest run && npx tsc --noEmit` → PASS (las 102 previas siguen pasando).
- [ ] **Step 5:** Commit `refactor: compartir truncado y capturas, agregar resultados a un run`.

### Task 2: Núcleo `LiveSession`

**Files:**
- Create: `src/live/session.ts`, `src/live/registry.ts`, `src/live/setup.ts`
- Test: `test/live/session.test.ts`, `test/live/setup.test.ts`

**Interfaces:**
- Consumes: Task 1, `resolveLink`, `getTestPoints`, `createRun`, `updateResults`, `addResultScreenshot`, `completeRun`, `loadConfig`, `readPat`, `createClient`.
- Produces:
  - `interface LiveTestEvent { title: string; tags: string[]; status: 'passed' | 'failed' | 'broken' | 'timedOut' | 'interrupted' | 'skipped' | string; start: number; stop: number; errorMessage?: string; stackTrace?: string; failedSteps: string[]; screenshot?: string; configuration?: string }` — `screenshot` ya validado por el adaptador.
  - `interface RunRegistry { getOrCreate(planId: number, create: () => Promise<number>): Promise<number>; list(): Promise<{ planId: number; runId: number; pending: boolean }[]>; markPending(planId: number): Promise<void> }`; `class MemoryRegistry implements RunRegistry`. La sesión llama `markPending(planId)` al guardar pendientes de ese plan.
  - `interface LiveSessionOptions { client: AzureClient | null; registry: RunRegistry; runName: (planId: number) => string; runComment: string; pendingDir: string; finishTimeoutMs?: number; closeRuns: boolean; log: (line: string) => void; now?: () => Date }` — `client: null` = sin PAT/config → todo a pendientes.
  - `class LiveSession { onTestEnd(e: LiveTestEvent): void; finish(): Promise<LiveSummary> }` — `onTestEnd` es síncrono para el framework: encola y devuelve; nunca lanza.
  - `interface LiveSummary { runs: { planId: number; runId: number; url: string; uploaded: number }[]; pendingFile?: string; pendingCount: number; unlinked: string[]; linkErrors: string[]; authFailure: boolean }`
  - `createLiveSetup(opts: { cwd: string; env: NodeJS.ProcessEnv; packageName: string; log: (l: string) => void; registry?: RunRegistry; closeRuns?: boolean; fetchImpl?: typeof fetch }): LiveSession | null` en `setup.ts` — `null` si `AZURE_TESTRUNS !== 'on'`; si falta el PAT o la config es inválida, avisa una vez y devuelve una sesión con `client: null`. Nombre del run `<packageName> · Plan <id> · <YYYY-MM-DD HH:mm>`; comentario `[azure-testruns:live-<marca de tiempo>]` + `CI_PIPELINE_URL` si existe; `buildId` no aplica.

Reglas del núcleo (en este orden por evento): sin vínculo → `unlinked`; por plan, run vía `registry.getOrCreate` (crea con `createRun`, `pointIds: []`); point por `getTestPoints(plan, suite, tc, e.configuration)` con caché por `(suite, tc, configuration)`, sin point → `linkErrors` (mensaje de `publish` v1); primer resultado del caso en el run → `addResults`, siguientes → `updateResults` con peor estado y comentario acumulado (`limitResultText`); captura solo si `Failed`. Operaciones encadenadas en una cola serie. Si una operación falla: si `isAuthFailure` → corte (`authFailure: true`, un aviso, desde ahí todo a pendientes); si no → el evento vuelve a la cola y se reintenta al siguiente evento y en `finish` (máximo 3 intentos por evento; luego a pendientes). `finish`: espera la cola con tope `finishTimeoutMs`; escribe pendientes (Task 3 define el formato — en esta tarea, `writePending` se inyecta como dependencia opcional con un stub que guarda en memoria); si `closeRuns` y no hay pendientes de ese run → `completeRun('Completed')`; con pendientes → el run queda `InProgress`.

- [ ] **Step 1: Pruebas que fallan** (cliente simulado con estado, `MemoryRegistry`):
  - 3 eventos de 2 planes → 2 runs creados una vez cada uno; 3 `addResults`; ambos cerrados `Completed`; `summary.runs[].uploaded` correcto.
  - 2 eventos del mismo TC (passed, failed) → 1 `addResults` + 1 `updateResults` con `Failed` y comentario de 2 líneas.
  - Evento sin `@TC` → `unlinked`, ninguna llamada.
  - Todas las llamadas 503 → `finish` resuelve, `pendingCount` = eventos, ningún `completeRun('Completed')`, `onTestEnd` nunca lanzó.
  - 2 eventos OK y luego 401 → `authFailure: true`, ninguna llamada después del 401, 1 aviso en el log, pendientes = los restantes, el run sigue `InProgress`.
  - Cliente cuya promesa nunca resuelve y `finishTimeoutMs: 50` → `finish` resuelve en < 1 s con todo en pendientes.
  - `createLiveSetup` con `AZURE_TESTRUNS` ausente → `null`; con `on` y sin PAT → sesión con `client: null` y un aviso que no contiene ningún secreto; con config JSON inválido → igual.
- [ ] **Step 2:** `npx vitest run test/live` → FAIL.
- [ ] **Step 3:** Implementar `registry.ts`, `session.ts`, `setup.ts`.
- [ ] **Step 4:** `npx vitest run && npx tsc --noEmit` → PASS.
- [ ] **Step 5:** Commit `feat: núcleo de publicación en vivo con cola, reintentos y corte`.

### Task 3: Pendientes y `publish-pending`

**Files:**
- Create: `src/live/pending.ts`, `src/publish-pending.ts`
- Modify: `src/live/session.ts` (usa `writePending` real), `src/cli.ts` (comando `publish-pending`)
- Test: `test/live/pending.test.ts`, `test/publish-pending.test.ts`, `test/cli.test.ts`

**Interfaces:**
- Produces:
  - `interface PendingResult { planId: number; suiteId: number; testCaseId: number; testCaseTitle: string; configuration?: string; resultId?: number; outcome: Outcome; startedDate: string; completedDate: string; durationInMs: number; errorMessage?: string; stackTrace?: string; comment?: string; screenshot?: string }`
  - `interface PendingFile { version: 1; createdAt: string; packageName: string; runComment: string; runs: { planId: number; runId?: number; name: string }[]; results: PendingResult[] }`
  - `writePending(dir: string, file: PendingFile): string` — crea la carpeta, nombre `<createdAt con ':' → '-'>-<pid>.json`, devuelve la ruta; nunca incluye el PAT.
  - `readPendingFiles(dir: string, warn: (m: string) => void): { path: string; file: PendingFile }[]` — ignora y avisa archivos inválidos.
  - `publishPending(opts: { dir: string; client: AzureClient; log: (l: string) => void }): Promise<{ files: number; uploaded: number; remaining: number; deleted: string[] }>` — por archivo: crea el run si `runId` falta, resuelve points, `addResults` (o `updateResults` si hay `resultId`), captura si existe y es válida, `completeRun('Completed')`; borra el archivo solo si todo subió; si no, reescribe el archivo solo con lo que falta (con el `runId` ya creado).
  - CLI: `azure-testruns publish-pending [--dir azure-testruns-pending]` → 0 si no quedó nada; 1 si quedó algo o hubo error (mensaje en español).

- [ ] **Step 1: Pruebas que fallan:** ida y vuelta `writePending`/`readPendingFiles`; el JSON escrito no contiene el valor del PAT usado en la prueba; `LiveSession` con todo 503 escribe un archivo con los resultados y `runs[].runId` cuando el run sí se creó; `publishPending` con un archivo de 2 resultados → 2 subidos, run cerrado, archivo borrado; con el segundo `addResults` fallando → archivo reescrito con 1 resultado y el `runId`; CLI `publish-pending` sin carpeta → 0 con "No hay resultados pendientes."; sin PAT → 1.
- [ ] **Step 2:** `npx vitest run` → FAIL en las nuevas.
- [ ] **Step 3:** Implementar y conectar en `session.ts` y `cli.ts`.
- [ ] **Step 4:** `npx vitest run && npx tsc --noEmit` → PASS.
- [ ] **Step 5:** Commit `feat: guardar pendientes y comando publish-pending`.

### Task 4: Reporter de Playwright

**Files:**
- Create: `src/adapters/playwright.ts`
- Modify: `package.json` (`exports`: `"./playwright": "./dist/adapters/playwright.js"`, `"./wdio-reporter"`, `"./wdio-service"` (Task 5), `"."`; peerDependencies opcionales; devDependency `@playwright/test`)
- Test: `test/adapters/playwright.test.ts`

**Interfaces:**
- Consumes: `createLiveSetup`, `LiveSession`, `safeScreenshot`.
- Produces: `export default class AzureTestRunsReporter implements Reporter` con opciones `{ configuration?: string; finishTimeoutMs?: number }`.
  - `onBegin(config, suite)`: `createLiveSetup({ cwd: config.rootDir ?? process.cwd(), … })`; `packageName` del `package.json` del cwd. Todo en `try/catch`.
  - `onTestEnd(test, result)`: ignora si `result.status === 'failed'|'timedOut'` y `result.retry < test.retries` (habrá otro intento); arma `LiveTestEvent` con `test.tags`, `test.title`, `result.status`, `result.startTime`, `result.duration`, `result.error?.message`/`stack`, pasos fallidos de `result.steps` (recursivo, categoría `test.step`), captura = primer adjunto `image/png` con `path`, validado con `safeScreenshot(config.outputDir, path)`.
  - `onEnd()`: `await session.finish()`; imprime el resumen en español (URLs, subidos, pendientes con la ruta del archivo y cómo subirlos, sin vínculo, errores de vínculo).
  - `printsToStdio()` → `false`.

- [ ] **Step 1: Pruebas que fallan** con objetos `TestCase`/`TestResult` simulados y `fetchImpl` simulado:
  - Sin `AZURE_TESTRUNS` → ninguna llamada a `fetch`, ningún archivo creado.
  - Prueba fallida con `retry 0` de `retries 1` → no se envía; el intento 1 aprobado → se envía `Passed`.
  - Prueba con tags `['@plan-1','@suite-2','@TC-3']` → un `addResults`; prueba de API sin tags → en "sin vínculo".
  - Config inexistente con `AZURE_TESTRUNS=on` → aviso, ninguna excepción en `onBegin`/`onTestEnd`/`onEnd`.
  - Adjunto PNG fuera de `outputDir` → no se sube.
- [ ] **Step 2:** `npx vitest run test/adapters/playwright.test.ts` → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** `npx vitest run && npx tsc --noEmit && npm run build` → PASS.
- [ ] **Step 5:** Commit `feat: reporter de Playwright`.

### Task 5: Reporter y servicio de WebdriverIO

**Files:**
- Create: `src/live/file-registry.ts`, `src/adapters/wdio-reporter.ts`, `src/adapters/wdio-service.ts`
- Modify: `package.json` (exports, devDependency `@wdio/reporter`)
- Test: `test/live/file-registry.test.ts`, `test/adapters/wdio.test.ts`

**Interfaces:**
- Consumes: Tasks 2-3, `src/utils`-style lock (implementar aquí con `fs.openSync(lock, 'wx')` y reintento cada 50 ms hasta 10 s).
- Produces:
  - `class FileRegistry implements RunRegistry` — archivo JSON `{ planId → runId }` en la ruta de `AZURE_TESTRUNS_REGISTRY`; `getOrCreate` toma el bloqueo, relee, crea solo si falta, escribe y suelta el bloqueo.
  - `export default class AzureTestRunsService` (lanzador): `onPrepare()` crea un archivo de registro temporal y pone su ruta en `process.env.AZURE_TESTRUNS_REGISTRY` (los workers la heredan); `onComplete()` cierra con `completeRun('Completed')` los runs del registro que no tengan pendientes (los que tengan `pending: true`, marcados por `markPending` desde los workers, quedan `InProgress`) y borra el registro. Nada lanza.
  - `export default class AzureTestRunsReporter extends WDIOReporter` (worker): crea la sesión con `FileRegistry` y `closeRuns: false`; configuración desde `capabilities.platformName` con mapa `options.configurations ?? { android: 'Android', ios: 'iOS' }` (sin distinguir mayúsculas); arma `LiveTestEvent` en `onTestEnd`/`onTestPass`/`onTestFail`/`onTestSkip` del escenario de Cucumber (tags de `test`/suite del escenario, título, estado, error); `onRunnerEnd` → `await session.finish()` (el reporter define `isSynchronised` como `false` hasta que termina, para que WebdriverIO espere).

- [ ] **Step 1: Pruebas que fallan:**
  - `FileRegistry`: dos instancias sobre el mismo archivo llaman `getOrCreate(1, create)` en paralelo → `create` se ejecuta una sola vez y ambas reciben el mismo id.
  - Servicio: `onPrepare` define `AZURE_TESTRUNS_REGISTRY`; `onComplete` cierra los runs sin pendientes y deja los marcados `pending`.
  - Reporter: dos "workers" (dos instancias) con escenarios del mismo plan → un solo `createRun`; `platformName: 'iOS'` → `getTestPoints` con `'iOS'`; `isSynchronised` es `false` hasta que `finish` resuelve; sin `AZURE_TESTRUNS` no hace llamadas.
- [ ] **Step 2:** `npx vitest run test/live/file-registry.test.ts test/adapters/wdio.test.ts` → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** `npx vitest run && npx tsc --noEmit && npm run build` → PASS.
- [ ] **Step 5:** Commit `feat: reporter y servicio de WebdriverIO`.

### Task 6: README

**Files:**
- Modify: `README.md`, `azure-testruns.config.example.json` (sin cambios si no hace falta)

- [ ] **Step 1:** Documentar en español: el reporter como forma principal (config de Playwright y de WebdriverIO con los bloques del spec), `AZURE_TESTRUNS=on` y por qué, en vivo, reintentos, corte por PAT, `azure-testruns-pending/` (agregarla al `.gitignore` de la suite) y `publish-pending`, Android/iOS automático, y `publish` sobre Allure como alternativa. Mantener `sync-cases` y las limitaciones conocidas; agregar: con WebdriverIO, un mismo caso en dos workers puede quedar con dos resultados.
- [ ] **Step 2:** `npx vitest run && npx tsc --noEmit && npm run build && node dist/cli.js --help` → PASS y la ayuda muestra `publish-pending`.
- [ ] **Step 3:** Commit `docs: reporter en vivo y publish-pending`.
