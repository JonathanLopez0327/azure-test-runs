# azure-testruns Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Paquete npm con dos comandos: `publish` (resultados de Allure → test runs de Azure Test Plans ligados a casos) y `sync-cases` (escenarios Gherkin → Test Cases de Azure + tag `@TC-<id>`).

**Architecture:** CLI en TypeScript sin framework. Capas puras (lectura de Allure, tags, Gherkin, combinación de resultados) probadas sin red; un cliente HTTP mínimo sobre `fetch` y módulos de API de Azure probados con un `fetch` simulado; dos orquestadores (`publish`, `syncCases`) que unen ambas.

**Tech Stack:** Node ≥ 20, TypeScript 5 (ESM), vitest, `@cucumber/gherkin` + `@cucumber/messages`, `fetch` nativo. Compilado con `tsc` a `dist/`.

**Spec:** `docs/superpowers/specs/2026-12-04-azure-testruns-design.md`

## Global Constraints

- PAT solo desde `AZURE_DEVOPS_PAT`; nunca en logs, mensajes de error ni archivos.
- Plan, suite y caso por tags: `@plan-<id>`, `@suite-<id>`, `@TC-<id>` (el del escenario manda sobre el del feature).
- Config versionada en `azure-testruns.config.json` (raíz de la suite que lo usa): `organization`, `project`, `areaPath?`, `automatedTestType?` (`Playwright` | `WebdriverIO`).
- API REST de Azure DevOps `api-version=7.1` (Test Plans: `7.1`; Test Runs: `7.1`; Work Items: `7.1`).
- Identificadores en inglés; mensajes al usuario, README y comentarios en español.
- Dependencias de runtime: solo `@cucumber/gherkin` y `@cucumber/messages`.
- Commits sin líneas de coautoría ni "Generated with".
- Estados: passed→`Passed`, failed/broken→`Failed`, skipped→`NotExecuted`, unknown→`Inconclusive`.
- Huella en el comentario del run: `[azure-testruns:<huella>]`.

## Review Focus

1. Carpeta de Allure con archivos que no son `*-result.json` (containers, adjuntos, `environment.properties`) o resultados sin labels `tag` → se ignoran o quedan "sin vínculo"; nada se cae. *(Task 2)*
2. Tags con o sin `@` y con mayúsculas distintas (`tc-48012`, `@TC-48012`, `@Plan-1`) → se reconocen igual. *(Task 2)*
3. `.feature` con fin de línea CRLF o sangría con tabs → `addTag` conserva el fin de línea y la sangría; el resto del archivo queda byte a byte igual. *(Task 3)*
4. Pasos con `<monto>`, `&`, comillas → el XML de pasos de Azure queda escapado y válido. *(Task 5)*
5. Azure responde 401 (PAT vencido) o 500 con un cuerpo largo → error claro en español, sin el PAT, cuerpo recortado a 300 caracteres; `publish` sale con código 1. *(Task 1 y Task 6)*

---

### Task 1: Esqueleto, configuración y cliente HTTP

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `src/config.ts`, `src/azure/client.ts`
- Test: `test/config.test.ts`, `test/azure/client.test.ts`

**Interfaces:**
- Produces:
  - `interface ToolConfig { organization: string; project: string; areaPath?: string; automatedTestType?: 'Playwright' | 'WebdriverIO' }`
  - `loadConfig(cwd: string): ToolConfig` — lee `azure-testruns.config.json`; error en español si falta o le falta `organization`/`project`.
  - `readPat(env: NodeJS.ProcessEnv): string` — lanza `MissingPatError` ("Falta la variable de entorno AZURE_DEVOPS_PAT.").
  - `class AzureError extends Error { status: number }`
  - `interface AzureClient { request<T>(method: string, path: string, opts?: { query?: Record<string, string | number | boolean>; body?: unknown; contentType?: string }): Promise<T>; baseUrl: string }`
  - `createClient(cfg: { organization: string; project: string; pat: string; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> }): AzureClient` — `baseUrl = https://dev.azure.com/<org>/<project>`; `path` relativo a `/_apis/`; agrega `api-version=7.1` si no viene en `query`.

- [ ] **Step 1: Escribir las pruebas que fallan**

`test/config.test.ts`: `loadConfig` lee un JSON temporal; `loadConfig` sin archivo lanza un error que contiene `azure-testruns.config.json`; `readPat({})` lanza `MissingPatError`; `readPat({ AZURE_DEVOPS_PAT: 'x' })` devuelve `'x'`.

`test/azure/client.test.ts` (con `fetchImpl` simulado):
- `request('GET','test/runs',{query:{planId:5}})` llama a `https://dev.azure.com/o/p/_apis/test/runs?planId=5&api-version=7.1` con `Authorization: Basic ` + base64(`:secreto`).
- 429 con `Retry-After: 2` y luego 200 → devuelve el 200; `sleep` recibió `2000`; máximo 3 reintentos para 429/5xx.
- 401 con cuerpo de 1000 caracteres → `AzureError` con `status 401`, mensaje que empieza con `Azure DevOps respondió 401` y longitud del cuerpo citado ≤ 300; `String(error)` no contiene `secreto`.
- `contentType: 'application/json-patch+json'` se envía en `Content-Type`.

- [ ] **Step 2: Ejecutar y verificar que fallan**

Run: `npx vitest run test/config.test.ts test/azure/client.test.ts` — Expected: FAIL (módulos inexistentes).

- [ ] **Step 3: Implementar `package.json` (name `azure-testruns`, `"type":"module"`, `bin: { "azure-testruns": "dist/cli.js" }`, scripts `build`, `test`, `typecheck`, `prepare: "npm run build"`), `tsconfig.json` (strict, `module: NodeNext`, `outDir: dist`), `src/config.ts` y `src/azure/client.ts`**

`prepare` compila al instalarse como dependencia git.

- [ ] **Step 4: Ejecutar y verificar que pasan**

Run: `npx vitest run && npx tsc --noEmit` — Expected: PASS, sin errores de tipos.

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "feat: esqueleto, configuración y cliente de Azure DevOps"
```

### Task 2: Tags y lectura de Allure

**Files:**
- Create: `src/links.ts`, `src/allure/reader.ts`, `src/allure/combine.ts`
- Test: `test/links.test.ts`, `test/allure/reader.test.ts`, `test/allure/combine.test.ts`, fixtures en `test/fixtures/allure-playwright/` y `test/fixtures/allure-wdio/`

**Interfaces:**
- Produces:
  - `type Outcome = 'Passed' | 'Failed' | 'NotExecuted' | 'Inconclusive'`
  - `interface Link { planId: number; suiteId: number; testCaseId: number }`
  - `normalizeTag(tag: string): string` — sin `@`, en minúsculas.
  - `resolveLink(tags: string[]): Link | null` — los tags llegan en orden feature → escenario; el último `@plan`/`@suite` gana; `null` si falta alguno de los tres.
  - `interface NormalizedResult { uuid: string; historyId: string; name: string; tags: string[]; outcome: Outcome; start: number; stop: number; errorMessage?: string; stackTrace?: string; failedSteps: string[]; screenshot?: string }` — `screenshot` = ruta absoluta del primer adjunto `image/png` del resultado o de sus pasos.
  - `readAllureResults(dirs: string[]): NormalizedResult[]` — lee solo `*-result.json`; por `historyId` repetido se queda con el de mayor `stop`.
  - `interface CaseResult { link: Link; outcome: Outcome; start: number; stop: number; errorMessage?: string; stackTrace?: string; comment: string; screenshot?: string; uuids: string[] }`
  - `combineByCase(results: NormalizedResult[]): { cases: CaseResult[]; unlinked: NormalizedResult[] }` — agrupa por `testCaseId`; `Failed` si alguno falla, si no `Passed` si alguno pasó, si no el primero; `start` mínimo, `stop` máximo; con más de un resultado, `comment` lista cada uno como `<estado> · <name>`; error y captura del primer fallo.
  - `fingerprint(results: NormalizedResult[], configuration: string): string` — sha256 de los `uuid` ordenados + configuración, primeros 16 hex.

- [ ] **Step 1: Fixtures reales**

Copiar a `test/fixtures/allure-playwright/` 3 resultados de `web_infocorp` (uno passed, uno failed con captura, uno skipped) y agregarles labels `tag` `plan-10`, `suite-20`, `TC-30`/`TC-31`. Para WebdriverIO, construir 2 resultados con la forma de `@wdio/allure-reporter` (labels `feature`, `tag` con `@`). Agregar un `*-container.json` y un `environment.properties`.

- [ ] **Step 2: Escribir las pruebas que fallan**

- `resolveLink(['@plan-1','suite-2','@TC-3'])` → `{planId:1,suiteId:2,testCaseId:3}`; `resolveLink(['Plan-1','@suite-2','@suite-9','tc-3']).suiteId` → `9`; sin `TC` → `null`.
- `readAllureResults([fixtures playwright])` → 3 resultados; ignora container y properties; el failed trae `errorMessage`, `failedSteps` no vacío y `screenshot` existente.
- Dos resultados con el mismo `historyId` → queda el de mayor `stop`.
- Resultado sin labels `tag` → aparece en `unlinked` de `combineByCase`.
- Dos resultados del mismo `TC` (passed + failed) → un `CaseResult` `Failed` con `comment` de 2 líneas.
- `fingerprint` igual para el mismo conjunto en otro orden y distinto si cambia la configuración.

- [ ] **Step 3: Ejecutar y verificar que fallan** — `npx vitest run test/links.test.ts test/allure` → FAIL.

- [ ] **Step 4: Implementar `src/links.ts`, `src/allure/reader.ts`, `src/allure/combine.ts`**

- [ ] **Step 5: Ejecutar y verificar que pasan** — `npx vitest run && npx tsc --noEmit` → PASS.

- [ ] **Step 6: Commit** — `git commit -am "feat: leer resultados de Allure y ligarlos por tags"` (con `git add` de los archivos nuevos).

### Task 3: Escaneo de Gherkin y escritura de tags

**Files:**
- Create: `src/gherkin/scanner.ts`, `src/gherkin/tagger.ts`
- Test: `test/gherkin/scanner.test.ts`, `test/gherkin/tagger.test.ts`, `test/fixtures/features/*.feature`

**Interfaces:**
- Consumes: `normalizeTag`, `resolveLink` de Task 2 (para tags efectivos).
- Produces:
  - `interface GherkinStep { keyword: string; text: string }` — `keyword` sin espacios (`Given`, `And`, `Dado`…), `keywordType` de `@cucumber/messages` en `type: 'Context' | 'Action' | 'Outcome' | 'Conjunction'`.
  - `interface ScenarioInfo { file: string; line: number; tagLine?: number; name: string; tags: string[]; isOutline: boolean; steps: (GherkinStep & { type: string })[]; examples: { header: string[]; rows: string[][] }[] }` — `line` 1-based del `Scenario`; `tags` = feature + regla + escenario, normalizados; incluye los pasos del `Background` al inicio.
  - `scanFeatures(dir: string): ScenarioInfo[]` — recursivo, `*.feature`, cualquier idioma (`# language:`).
  - `addTag(content: string, scenarioLine: number, tagLine: number | undefined, tag: string): string` — con `tagLine` agrega ` @TC-…` al final de esa línea; sin él inserta una línea nueva antes de `scenarioLine` con la misma sangría; conserva `\r\n` si el archivo lo usa.

- [ ] **Step 1: Escribir las pruebas que fallan**

- Feature con `@plan-1 @suite-2`, un escenario con `@TC-5`, otro sin tags y un `Scenario Outline` con Examples de 2 filas → 3 `ScenarioInfo`; el outline tiene `isOutline` y `examples[0].rows.length === 2`; el segundo escenario tiene `tags` `['plan-1','suite-2']` y `tagLine` indefinido.
- Feature en español (`# language: es`, `Escenario:`) se escanea.
- `addTag` con línea de tags → la línea termina en `@TC-9`; sin línea → nueva línea `    @TC-9` (misma sangría que el `Scenario`), el resto del texto idéntico.
- Archivo CRLF con sangría de tabs → el resultado sigue con `\r\n` y la línea insertada usa el tab.

- [ ] **Step 2: Ejecutar y verificar que fallan** — `npx vitest run test/gherkin` → FAIL.

- [ ] **Step 3: Implementar con `@cucumber/gherkin` (`GherkinClassicTokenMatcher`, `AstBuilder`, `Parser`) e `IdGenerator.uuid()` de `@cucumber/messages`**

- [ ] **Step 4: Ejecutar y verificar que pasan** — `npx vitest run && npx tsc --noEmit` → PASS.

- [ ] **Step 5: Commit** — `git commit -m "feat: escanear features y escribir tags @TC"`.

### Task 4: API de test runs

**Files:**
- Create: `src/azure/test-runs.ts`
- Test: `test/azure/test-runs.test.ts`

**Interfaces:**
- Consumes: `AzureClient` (Task 1), `Outcome` (Task 2).
- Produces:
  - `getTestPoints(client: AzureClient, planId: number, suiteId: number, testCaseId: number, configurationName?: string): Promise<{ id: number; configurationName: string }[]>` — `GET testplan/Plans/{plan}/Suites/{suite}/TestPoint?testCaseId=` (7.1); filtra por `configuration.name` si se indica, sin distinguir mayúsculas.
  - `findRunByFingerprint(client: AzureClient, planId: number, fp: string): Promise<number | null>` — `GET test/runs?planId=&automated=true&includeRunDetails=true&$top=100`; busca `[azure-testruns:<fp>]` en `comment`; ignora runs `Aborted`.
  - `createRun(client: AzureClient, input: { name: string; planId: number; pointIds: number[]; comment: string; buildId?: number }): Promise<{ id: number; webUrl: string }>` — `POST test/runs` con `automated: true`, `state: 'InProgress'`.
  - `listRunResults(client: AzureClient, runId: number): Promise<{ id: number; pointId: number }[]>`
  - `interface ResultUpdate { id: number; outcome: Outcome; startedDate: string; completedDate: string; durationInMs: number; errorMessage?: string; stackTrace?: string; comment?: string }`
  - `updateResults(client: AzureClient, runId: number, updates: ResultUpdate[]): Promise<void>` — `PATCH test/Runs/{run}/results`, `state: 'Completed'`, en lotes de 100.
  - `addResultScreenshot(client: AzureClient, runId: number, resultId: number, filePath: string): Promise<void>` — `POST test/Runs/{run}/Results/{id}/attachments`, `attachmentType: 'GeneralAttachment'`, base64.
  - `completeRun(client: AzureClient, runId: number, state: 'Completed' | 'Aborted'): Promise<void>`

- [ ] **Step 1: Escribir las pruebas que fallan** (cliente simulado que registra método, path, query y body): una por función, comprobando path, query y campos del body arriba indicados; `getTestPoints` con dos configuraciones y `configurationName: 'android'` devuelve solo la de Android; `findRunByFingerprint` encuentra la huella en un run `Completed` y no en uno `Aborted`; `updateResults` con 150 updates hace 2 llamadas.

- [ ] **Step 2: Ejecutar y verificar que fallan** — `npx vitest run test/azure/test-runs.test.ts` → FAIL.

- [ ] **Step 3: Implementar `src/azure/test-runs.ts`** — `webUrl` = `${client.baseUrl}/_testManagement/runs?_a=runCharts&runId=<id>`.

- [ ] **Step 4: Ejecutar y verificar que pasan** — `npx vitest run && npx tsc --noEmit` → PASS.

- [ ] **Step 5: Commit** — `git commit -m "feat: API de test runs de Azure"`.

### Task 5: API de test cases

**Files:**
- Create: `src/azure/test-cases.ts`
- Test: `test/azure/test-cases.test.ts`

**Interfaces:**
- Consumes: `AzureClient`, `GherkinStep` (Task 3).
- Produces:
  - `toAzureSteps(steps: (GherkinStep & { type: string })[]): { action: string; expected: string }[]` — `Context`/`Action` abren un paso nuevo (`"<keyword> <text>"`); `Outcome` y los `Conjunction` que le siguen van a `expected` del paso abierto (unidos por salto de línea); un `Outcome` sin paso previo abre uno con acción vacía.
  - `buildStepsXml(steps: { action: string; expected: string }[]): string` — formato `<steps id="0" last="N"><step id="1" type="ValidateStep"><parameterizedString isformatted="true">…</parameterizedString><parameterizedString isformatted="true">…</parameterizedString><description/></step>…</steps>`, texto escapado para XML y luego para HTML dentro de `parameterizedString`.
  - `findCaseByTitle(client: AzureClient, planId: number, suiteId: number, title: string): Promise<number | null>` — `GET testplan/Plans/{p}/Suites/{s}/TestCase`, sigue `continuationToken`, compara `workItem.name` exacto.
  - `createTestCase(client: AzureClient, input: { title: string; steps: { action: string; expected: string }[]; tags: string[]; areaPath?: string; automatedTestName: string; automatedTestType: string; parametersXml?: string }): Promise<number>` — `POST wit/workitems/$Test Case` con JSON Patch: `System.Title`, `Microsoft.VSTS.TCM.Steps`, `System.Tags` (unidos por `; `), `System.AreaPath` si viene, `Microsoft.VSTS.TCM.AutomationStatus = Automated`, `Microsoft.VSTS.TCM.AutomatedTestName`, `Microsoft.VSTS.TCM.AutomatedTestType`, `Microsoft.VSTS.TCM.LocalDataSource` (= `parametersXml`, solo Outline).
  - `addCaseToSuite(client: AzureClient, planId: number, suiteId: number, testCaseId: number): Promise<void>` — `POST testplan/Plans/{p}/Suites/{s}/TestCase` con `[{ workItem: { id } }]`.

- [ ] **Step 1: Escribir las pruebas que fallan**

- `toAzureSteps` sobre Given/And/When/Then/And → 2 pasos; el segundo con `expected` de 2 líneas.
- `buildStepsXml` con `Cuando ingreso "<monto>" & confirmo` → el XML parsea (con `DOMParser` de `@xmldom/xmldom`, solo dev) y conserva el texto original al decodificarlo.
- `createTestCase` envía `Content-Type: application/json-patch+json` y los 7 campos arriba; sin `areaPath` no manda `System.AreaPath`.
- `findCaseByTitle` sigue dos páginas y encuentra el título en la segunda.

- [ ] **Step 2: Ejecutar y verificar que fallan** — `npx vitest run test/azure/test-cases.test.ts` → FAIL.

- [ ] **Step 3: Implementar `src/azure/test-cases.ts`** (agregar `@xmldom/xmldom` como devDependency).

- [ ] **Step 4: Ejecutar y verificar que pasan** — `npx vitest run && npx tsc --noEmit` → PASS.

- [ ] **Step 5: Commit** — `git commit -m "feat: API de test cases de Azure"`.

### Task 6: Orquestador publish

**Files:**
- Create: `src/publish.ts`
- Test: `test/publish.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 2 y 4.
- Produces:
  - `interface PublishOptions { dirs: string[]; configuration?: string; name?: string; force: boolean; dryRun: boolean; packageName: string; client: AzureClient; env: NodeJS.ProcessEnv; now: Date; log: (line: string) => void }`
  - `interface PublishSummary { runs: { planId: number; runId?: number; url?: string; published: number; skippedReason?: 'already-published' }[]; unlinked: string[]; linkErrors: string[] }`
  - `publish(opts: PublishOptions): Promise<PublishSummary>`

Flujo por plan, en este orden: huella (`fingerprint` de los resultados de ese plan + `configuration ?? 'default'`) → `findRunByFingerprint` (si existe y no `force`: `skippedReason`) → `getTestPoints` por caso (sin point: `linkErrors` con `TC-<id> no está en la suite <s>` y ese caso no se publica) → `createRun` (nombre por defecto `<packageName> · Plan <id> · <YYYY-MM-DD HH:mm>` en hora local; `comment` con la huella y `CI_PIPELINE_URL` si existe; `buildId` de `BUILD_BUILDID`) → `listRunResults` → `updateResults` → `addResultScreenshot` para cada caso `Failed` con captura → `completeRun('Completed')`. Si algo falla después de `createRun`: `completeRun('Aborted')` y se relanza el error. `dryRun` no llama a ningún POST/PATCH y registra lo que haría.

- [ ] **Step 1: Escribir las pruebas que fallan** (cliente simulado con estado):
- Fixture con 2 planes → 2 runs creados, ambos cerrados `Completed`, resumen con 2 URLs.
- Misma corrida publicada dos veces → la segunda devuelve `skippedReason: 'already-published'` y no hay segundo `createRun`; con `force` sí lo crea.
- Caso sin point en la suite → aparece en `linkErrors`; el run se crea con los demás.
- `updateResults` lanza 500 → se llamó `completeRun(…, 'Aborted')` y `publish` rechaza.
- Con `configuration: 'Android'` → `getTestPoints` recibió `'Android'` y la huella difiere de la de `iOS`.
- `dryRun` → ninguna llamada POST/PATCH.

- [ ] **Step 2: Ejecutar y verificar que fallan** — `npx vitest run test/publish.test.ts` → FAIL.

- [ ] **Step 3: Implementar `src/publish.ts`**

- [ ] **Step 4: Ejecutar y verificar que pasan** — `npx vitest run && npx tsc --noEmit` → PASS.

- [ ] **Step 5: Commit** — `git commit -m "feat: publicar corridas de Allure como test runs"`.

### Task 7: Orquestador sync-cases

**Files:**
- Create: `src/sync-cases.ts`
- Test: `test/sync-cases.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 3 y 5.
- Produces:
  - `interface SyncOptions { dir: string; apply: boolean; config: ToolConfig; client: AzureClient; log: (line: string) => void }`
  - `interface SyncSummary { created: { file: string; name: string; testCaseId: number }[]; reused: { file: string; name: string; testCaseId: number }[]; wouldCreate: { file: string; name: string; planId: number; suiteId: number }[]; skipped: { file: string; name: string; reason: 'already-tagged' | 'no-plan-or-suite' }[] }`
  - `syncCases(opts: SyncOptions): Promise<SyncSummary>`

Por escenario sin `TC` con plan y suite: sin `apply` → `wouldCreate`; con `apply` → `findCaseByTitle` (reutiliza) o `createTestCase` + `addCaseToSuite`; luego `addTag` y escritura del archivo **antes** de pasar al siguiente escenario (releer el archivo antes de cada escritura, porque las líneas se desplazan). `automatedTestName` = `<ruta del feature relativa a dir>::<nombre>`; `automatedTestType` = `config.automatedTestType ?? 'Playwright'`; `tags` = tags propios del escenario sin los de vínculo. Outline: `parametersXml` con `<NewDataSet><Table1><col>valor</col>…</Table1>…</NewDataSet>` desde Examples.

- [ ] **Step 1: Escribir las pruebas que fallan** (features copiados a una carpeta temporal):
- Sin `apply` → `wouldCreate` con 2 escenarios; ningún archivo cambió; ninguna llamada POST.
- Con `apply` → 2 casos creados, ambos archivos tienen su `@TC-<id>` en la línea correcta aunque estén en el mismo archivo.
- Caso con el mismo título ya en la suite → `reused`, sin `createTestCase`.
- Escenario ya con `@TC` → `skipped: 'already-tagged'`; sin `@plan` → `skipped: 'no-plan-or-suite'`.
- `createTestCase` falla en el segundo escenario → el primero ya quedó escrito en el archivo; `syncCases` rechaza.

- [ ] **Step 2: Ejecutar y verificar que fallan** — `npx vitest run test/sync-cases.test.ts` → FAIL.

- [ ] **Step 3: Implementar `src/sync-cases.ts`**

- [ ] **Step 4: Ejecutar y verificar que pasan** — `npx vitest run && npx tsc --noEmit` → PASS.

- [ ] **Step 5: Commit** — `git commit -m "feat: crear casos de Azure desde los features"`.

### Task 8: CLI y README

**Files:**
- Create: `src/cli.ts`, `README.md`, `azure-testruns.config.example.json`
- Test: `test/cli.test.ts`

**Interfaces:**
- Consumes: `loadConfig`, `readPat`, `createClient`, `publish`, `syncCases`.
- Produces: `main(argv: string[], deps?: { env?: NodeJS.ProcessEnv; cwd?: string; fetchImpl?: typeof fetch; log?: (l: string) => void }): Promise<number>` — devuelve el código de salida; `src/cli.ts` tiene shebang y llama `process.exit(await main(process.argv.slice(2)))`. Argumentos con `node:util` `parseArgs`.

- [ ] **Step 1: Escribir las pruebas que fallan**
- `main(['publish','x'], {env:{}})` → `1` y el log dice `Falta la variable de entorno AZURE_DEVOPS_PAT.`; no hubo `fetch`.
- `main(['publish', fixtures, '--dry-run'], …)` → `0`.
- `main(['sync-cases', dir])` sin `--apply` → `0` y el log dice cuántos casos crearía.
- Comando desconocido → `1` con la ayuda.
- Azure 401 → `1`, el log no contiene el PAT.

- [ ] **Step 2: Ejecutar y verificar que fallan** — `npx vitest run test/cli.test.ts` → FAIL.

- [ ] **Step 3: Implementar `src/cli.ts`; escribir `README.md`** (instalación como dependencia git por SSH, config, PAT y permisos, tags, los dos comandos con ejemplos, script sugerido `"azure:publish": "azure-testruns publish allure-results"`, paso de pipeline con `continueOnError`, regla de `sync-cases --apply` solo desde `develop`).

- [ ] **Step 4: Ejecutar todo y compilar** — `npx vitest run && npx tsc --noEmit && npm run build && node dist/cli.js --help` → PASS y la ayuda en español.

- [ ] **Step 5: Commit** — `git commit -m "feat: CLI y documentación"`.

### Verificación real (con OK del usuario, fuera de las tareas)

1. En `PruebaQA1`: crear una suite de prueba, poner `@plan`/`@suite` en un feature pequeño copiado, `sync-cases` (vista previa) y luego `--apply`.
2. Correr ese feature, `publish` sobre sus `allure-results`, revisar el run en Azure (resultados ligados, captura del fallo) y volver a ejecutar `publish` para comprobar que no duplica.
3. Crear el repo en Azure Repos y hacer push, con OK del usuario.
