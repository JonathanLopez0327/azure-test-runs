# Diseño: `azure-testruns` — registro de corridas en Azure Test Plans

Fecha: 04/12/2026

## Intención

Los interesados del proyecto siguen métricas y el registro de las corridas
automatizadas en Azure DevOps. Hoy las corridas de las suites (web con
Playwright, app con WebdriverIO) solo quedan en reportes de Allure locales.
Este paquete publica cada corrida como un **test run** de Azure Test Plans,
con **cada resultado ligado a su caso de prueba**, para que Azure muestre
tendencia por caso, porcentaje de aprobación por plan e historial.

Los casos de prueba de Azure todavía no existen y aún no se decidió en qué
plan y suite van a vivir; puede ser más de un plan o suite.

## Objetivos

- Un paquete npm en TypeScript usable por las dos suites:
  - `web_infocorp`: Playwright + playwright-bdd + allure-playwright.
  - `app_infocorp`: WebdriverIO 9 + Cucumber + @wdio/allure-reporter.
- Comando `publish`: lee una carpeta `allure-results` y crea en Azure un test
  run por plan, con un resultado por caso y la captura de los fallos.
- Comando `sync-cases`: lee los `.feature`, crea en Azure un Test Case por
  escenario que aún no tenga `@TC-<id>`, lo agrega a su suite y escribe el tag
  `@TC-<id>` en el `.feature`.
- El PAT se toma de la variable de entorno `AZURE_DEVOPS_PAT`.
- El plan y la suite quedan **en el código**, como tags de Gherkin.

## No objetivos

- No es un reporter en vivo: no publica mientras la suite corre.
- No reemplaza Allure; lo usa como entrada.
- No sincroniza en sentido inverso (Azure → `.feature`), ni actualiza casos
  existentes cuando cambia el escenario (posible versión futura).
- No crea planes ni suites; se crean a mano en Azure.

## Anti-objetivos (fallaría aunque técnicamente funcione)

- Que un problema de Azure (PAT vencido, red, API caída) haga fallar la
  corrida de pruebas. `publish` es un paso aparte y la suite no lo conoce.
- Que `sync-cases` cree casos duplicados al ejecutarse dos veces, o que
  reescriba el `.feature` más allá de agregar tags.
- Que el PAT aparezca en logs, errores o archivos.

## Restricciones

- Azure DevOps Services: organización `BR-ValueCenter`, proyecto
  `azd-bdr-proy-plataforma-central` (configurable). API REST 7.1.
- Autenticación Basic con `:<PAT>` desde `AZURE_DEVOPS_PAT`. El PAT necesita
  permisos de *Test Management (read & write)* y *Work Items (read & write)*.
- `app_infocorp` está en GitLab; el paquete se instala como dependencia git
  por SSH desde Azure Repos (`git+ssh://…`), sin feed de artefactos.
- Convenciones de los repos del equipo: identificadores en inglés; mensajes,
  documentación y textos que ve el usuario en español.
- Node ≥ 20. Sin dependencias pesadas: `fetch` nativo; un parser de Gherkin
  (`@cucumber/gherkin` + `@cucumber/messages`) solo para `sync-cases`.

## Enfoques considerados

1. **Comando que lee Allure (elegido).** Un CLI que se ejecuta después de la
   corrida y lee `allure-results`. Una sola implementación para Playwright y
   WebdriverIO, no toca la configuración de las suites, permite volver a
   publicar una corrida ya hecha y funciona igual en local y en pipeline.
   Depende de que las suites generen Allure, cosa que ya hacen.
2. Reporters nativos por framework con núcleo compartido. Resultados en vivo,
   pero dos integraciones que mantener, el modelo multiproceso de WebdriverIO
   lo complica y una caída de Azure a mitad de corrida deja el run
   incompleto.
3. Leer el JSON de Cucumber. Formato estándar, pero ninguna suite lo genera
   hoy y trae menos datos que Allure.

El usuario eligió el enfoque 1. Para crear los casos eligió que el paquete
los cree desde los `.feature` (frente a crearlos a mano o ligarlos por
nombre).

## Decisiones del usuario

- Cada resultado queda ligado a un caso de prueba de Azure.
- Plan y suite **en el código**, no en variables de entorno, porque puede
  haber más de un plan o suite.
- Los casos los crea el paquete (`sync-cases`) y escribe `@TC-<id>`.
- PAT desde variable de entorno.
- Se publican **solo las corridas oficiales** (regresiones y pipelines),
  ejecutando `publish` a propósito. `publish` nunca corre solo al terminar
  la suite, así las corridas de desarrollo no entran en las métricas.
- En la app, **cada plataforma (Android, iOS) se ve por separado**: es una
  configuración de prueba de Azure, con su propio resultado y su propio
  porcentaje de aprobación.

## Vínculo escenario ↔ Azure: tags

```gherkin
@plan-46896 @suite-47100
Feature: Créditos

  @TC-48012
  Scenario: El detalle del crédito muestra su información general

  @suite-47105 @TC-48020
  Scenario: Otro escenario que vive en otra suite del mismo plan
```

- `@plan-<id>` y `@suite-<id>`: en el feature (los heredan sus escenarios) o
  en el escenario (manda sobre el del feature). Un escenario pertenece a un
  solo plan y una sola suite.
- `@TC-<id>`: el Test Case de Azure, siempre en el escenario.
- Allure ya trae en sus labels `tag` los tags del feature y del escenario
  (verificado en `web_infocorp`); hay que verificarlo en `app_infocorp`.
  Los tags pueden venir con o sin `@`: se normalizan. Si en la app faltaran,
  se ajusta la configuración de `@wdio/allure-reporter` de la app para que
  los registre (no se lee el `.feature` desde `publish`). *(Decisión del
  diseñador.)*

## Comando `publish`

```
npx azure-testruns publish <allure-results>... [--configuration "<nombre>"]
                           [--name "<nombre>"] [--force] [--dry-run]
```

- Acepta una o varias carpetas de resultados (por ejemplo, cuando la
  corrida completa se divide por usuario en varios procesos) y las combina
  en un solo run por plan. *(Decisión del diseñador.)*
- `--configuration`: nombre de la configuración de prueba de Azure
  (`Android`, `iOS`). Cada plataforma de la app genera su propia carpeta y se
  publica con su configuración; la web usa la configuración por defecto de
  la suite si no se indica. Los points se filtran por esa configuración.

1. Lee `*-result.json` de la carpeta. Si un mismo escenario aparece varias
   veces por reintentos (mismo `historyId`), se toma el último intento.
2. Agrupa por plan. Los resultados sin `@plan`/`@suite`/`@TC` no se
   publican; se listan en el resumen final como "sin vínculo".
3. Para cada plan:
   - Busca los **test points** de cada caso en su suite
     (`GET testplan/Plans/{plan}/Suites/{suite}/TestPoint?testCaseId=…`).
     Si el caso no está en esa suite, el resultado se lista como error de
     vínculo y no se publica.
   - Crea el run automatizado con esos points
     (`POST test/runs`, `automated: true`, `plan.id`, `pointIds`).
   - Actualiza cada resultado (`PATCH test/Runs/{run}/results`) con:
     `outcome`, `startedDate`, `completedDate`, `durationInMs`,
     `errorMessage` y `stackTrace` (de `statusDetails` de Allure),
     `comment` con los pasos fallidos.
   - Si un caso aparece más de una vez con la misma configuración (sin ser
     reintento ni Outline), se combina en un resultado: `Failed` si falla
     alguna copia. *(Decisión del diseñador.)*
   - Adjunta la captura del fallo
     (`POST test/Runs/{run}/Results/{id}/attachments`, base64). Videos y
     trazas no se suben (pesan demasiado; Allure los conserva).
   - Cierra el run (`PATCH test/runs/{run}`, `state: Completed`).
4. Imprime el resumen: runs creados con su URL, resultados publicados, sin
   vínculo y errores.

Mapeo de estados Allure → Azure: `passed` → `Passed`, `failed` y `broken`
→ `Failed`, `skipped` → `NotExecuted`, `unknown` → `Inconclusive`.

**Escenarios de tipo Scenario Outline:** un solo caso de Azure por outline
(el tag `@TC` va sobre el `Scenario Outline`). En `publish`, todas las filas
de Examples se combinan en un resultado del caso: `Failed` si falla alguna;
el `comment` lista cada fila con su estado. *(Decisión del diseñador.)*

**Sin duplicados al volver a publicar:** cada conjunto de resultados tiene
una huella (hash de los `uuid` de Allure + configuración) que se guarda en el
comentario del run. Antes de crear nada, `publish` busca runs del plan con
esa huella; si existe, no publica y lo informa. `--force` publica de todos
modos. Si la publicación falla a mitad, el run se cierra como `Aborted` para
que no cuente en las métricas, y se puede volver a publicar.
*(Decisión del diseñador.)*

**Identidad:** por ahora se publica con el PAT personal de quien ejecuta la
regresión; el run y los casos quedan a su nombre. En un pipeline se usará
el PAT de una cuenta de servicio cuando exista. En GitLab CI (`app_infocorp`)
no hay `BUILD_BUILDID`: si existe `CI_PIPELINE_URL`, se escribe en el
comentario del run. *(Decisión del diseñador.)*

**Nombre del run:** `--name` o, por defecto,
`<nombre del package.json> · <plan> · <fecha y hora local>`. Si el entorno
trae `BUILD_BUILDID` (pipeline de Azure), se asocia el run al build.

**Códigos de salida:** `0` si publicó (aunque haya resultados sin vínculo);
`1` si no pudo publicar (PAT ausente o inválido, red, API). El paso del
pipeline puede marcarse `continueOnError` para que nunca bloquee.

## Comando `sync-cases`

```
npx azure-testruns sync-cases <carpeta de features> [--apply]
```

- Por defecto es una vista previa: lista qué casos crearía y en qué suite,
  sin tocar Azure ni archivos. Solo con `--apply` crea y escribe.
- Para cada escenario sin `@TC` que tenga `@plan` y `@suite` efectivos:
  1. Crea el work item `Test Case`
     (`POST wit/workitems/$Test Case`): título = nombre del escenario;
     pasos (`Microsoft.VSTS.TCM.Steps`) = los pasos de Gherkin, los
     Given/When/And como acción y los Then (y sus And) como resultado
     esperado del paso anterior; para Outline, los Examples como
     parámetros; `System.Tags` = los tags del escenario salvo los de
     vínculo; `System.AreaPath` desde la configuración si existe.
     Se marca como automatizado: `Microsoft.VSTS.TCM.AutomationStatus` =
     `Automated`, `AutomatedTestName` = `<ruta del feature>::<escenario>`,
     `AutomatedTestType` = `Playwright` o `WebdriverIO` (desde la
     configuración). *(Decisión del diseñador.)*
  0. Antes de crear, busca en la suite un caso con el mismo título. Si
     existe, lo reutiliza (escribe su `@TC`) en vez de crear otro; así una
     rama descartada o dos ramas no duplican casos. *(Decisión del
     diseñador.)*
  2. Lo agrega a la suite (`POST testplan/Plans/{plan}/Suites/{suite}/TestCase`).
  3. Escribe `@TC-<id>` en el `.feature`: si el escenario ya tiene una línea
     de tags, lo agrega al final de esa línea; si no, inserta una línea con
     la misma sangría encima del `Scenario`. No cambia nada más del archivo.
- Idempotente: un escenario que ya tiene `@TC` no se toca. Escribe el tag
  después de crear cada caso (no al final), para que un corte a mitad no
  deje casos creados sin tag.
- Se ejecuta con `--apply` solo desde `develop` actualizado, por una persona,
  y el cambio de tags se sube en un PR. *(Decisión del diseñador.)*
- Escenarios marcados `@skip` también se crean (son casos del plan); los
  escenarios sin `@plan`/`@suite` se listan como omitidos.

## Configuración

Archivo `azure-testruns.config.json` en la raíz de cada suite (versionado):

```json
{
  "organization": "BR-ValueCenter",
  "project": "azd-bdr-proy-plataforma-central",
  "areaPath": "azd-bdr-proy-plataforma-central\\…"
}
```

Secretos solo por entorno: `AZURE_DEVOPS_PAT`. Si falta, el comando termina
con un mensaje claro y código `1`, sin llamar a Azure.

## Estructura del paquete

```
src/
  cli.ts              # comandos publish y sync-cases
  config.ts           # lee config + AZURE_DEVOPS_PAT
  azure/client.ts     # fetch con auth, reintentos 429/5xx, nunca loguea el PAT
  azure/test-runs.ts  # runs, results, attachments, points
  azure/test-cases.ts # work items Test Case y alta en suite
  allure/reader.ts    # allure-results → resultados normalizados
  gherkin/scanner.ts  # .feature → escenarios con tags efectivos
  gherkin/tagger.ts   # escribe @TC-<id> en el archivo
  links.ts            # tags → { plan, suite, testCase }
```

## Verificación

- Pruebas unitarias (vitest) con la API de Azure simulada: lectura de
  Allure de Playwright y de WebdriverIO (fixtures reales de cada suite),
  agrupación por plan, Outline, reintentos, escritura de tags en archivos
  con y sin línea de tags.
- Prueba real, con OK del usuario, en un plan de pruebas de Azure
  (existen `PruebaQA1` y `PruebaQA2`): `sync-cases --apply` sobre un feature
  pequeño y `publish` de una corrida, revisando el run en Azure.

## Lo que queda al constructor

- Detalles de reintentos y paginación de la API.
- Formato exacto del `comment` y del resumen en consola.
- Cómo instalarlo en cada suite (script `npm run azure:publish`) y el paso
  de pipeline, documentados en el README del paquete.
- Dónde se crea el repo en Azure Repos: se confirma con el usuario antes de
  crearlo o hacer push.
