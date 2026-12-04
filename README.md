# azure-testruns

CLI que conecta una suite de pruebas automatizadas con Azure DevOps Test Plans:

- Los **reporters en vivo** (Playwright y WebdriverIO) publican cada resultado en Azure DevOps mientras corre la suite, en un test run por plan, con el error y la captura del fallo.
- `publish` hace lo mismo a partir de los resultados de Allure de una corrida ya terminada (alternativa).
- `publish-pending` sube los resultados que el reporter no pudo subir.
- `sync-cases` crea los Test Cases de Azure a partir de los `.feature` (Gherkin) y escribe el tag `@TC-<id>` en cada escenario.

Funciona con suites Playwright y WebdriverIO. Requiere Node 20 o superior.

## Instalación

Se instala como dependencia git por SSH. La URL es un marcador: reemplace `<org>` y `<proyecto>` cuando el repositorio exista.

```bash
npm install --save-dev "git+ssh://git@ssh.dev.azure.com/v3/<org>/<proyecto>/azure-testruns"
```

El paquete se compila solo al instalarse (`prepare`).

## Configuración

Cree `azure-testruns.config.json` en la raíz de la suite que lo usa (hay un ejemplo en `azure-testruns.config.example.json`):

```json
{
  "organization": "BR-ValueCenter",
  "project": "azd-bdr-proy-plataforma-central",
  "automatedTestType": "Playwright"
}
```

| Campo               | Obligatorio | Descripción                              |
| ------------------- | ----------- | ---------------------------------------- |
| `organization`      | sí          | Organización de Azure DevOps             |
| `project`           | sí          | Proyecto de Azure DevOps                 |
| `areaPath`          | no          | Area Path de los Test Cases que se crean |
| `automatedTestType` | no          | `Playwright` o `WebdriverIO`             |

### Token de acceso (PAT)

El PAT se lee **solo** de la variable de entorno `AZURE_DEVOPS_PAT`. Nunca se escribe en archivos ni en los logs.

```bash
export AZURE_DEVOPS_PAT=...
```

Permisos (scopes) necesarios del PAT:

- Test Management: Read & write
- Work Items: Read & write

## Reporter en vivo

Es la forma principal de usar el paquete: cada prueba que termina se sube a su Test Plan sin esperar al final de la corrida.

**Solo escribe con `AZURE_TESTRUNS=on`.** Sin esa variable el reporter no hace nada (ni red ni archivos), así que las ejecuciones locales de depuración no ensucian Azure. Actívela solo en las corridas oficiales (por ejemplo, el pipeline sobre `develop`). Requiere `AZURE_DEVOPS_PAT` y `azure-testruns.config.json` (ver Configuración).

```bash
AZURE_TESTRUNS=on AZURE_DEVOPS_PAT=... npx playwright test
```

### Playwright

Requiere `@playwright/test` 1.42 o superior. Ejecute siempre desde la raíz de la suite: el reporter usa `process.cwd()` para buscar la configuración, el `package.json` y la carpeta de pendientes.

```ts
// playwright.config.ts
reporter: [
  ['list'],
  ['allure-playwright', { /* ... */ }],
  ['azure-testruns/playwright', {
    // configuration: 'Android',   // opcional
    // finishTimeoutMs: 60000,     // opcional
  }],
],
```

| Opción            | Descripción                                                                     |
| ----------------- | ------------------------------------------------------------------------------- |
| `configuration`   | Configuración del plan, p. ej. `Android` o `iOS`                                |
| `finishTimeoutMs` | Tope para vaciar la cola al terminar la corrida (por defecto 60 s)              |

Solo se sube el **último intento** de cada prueba: un reintento que pasa cuenta como `Passed`.

### WebdriverIO

WebdriverIO 9 no resuelve el nombre `'azure-testruns/wdio-service'` como texto: hay que importar las clases en el `wdio.conf`. Requiere `@wdio/reporter` ^9.31.2.

```ts
// wdio.conf.ts
import AzureTestRunsService from 'azure-testruns/wdio-service';
import AzureTestRunsReporter from 'azure-testruns/wdio-reporter';

export const config = {
  // ...
  reporterSyncTimeout: 70000,
  services: [[AzureTestRunsService, {}]],
  reporters: [
    'spec',
    [AzureTestRunsReporter, { configurations: { android: 'Android', ios: 'iOS' }, finishTimeoutMs: undefined }],
  ],
};
```

- **Android / iOS automático.** Se detecta con el `platformName` de las capabilities de cada worker. El mapa por defecto es `{ android: 'Android', ios: 'iOS' }`; `configurations` permite cambiarlo.
- **`reporterSyncTimeout: 70000` (recomendado).** WebdriverIO solo espera al reporter ese tiempo al cerrar cada worker (5000 ms por defecto). Con el valor por defecto el reporter espera a Azure unos 3,5 s y avisa con una sugerencia; lo que no alcanzó a subir va a pendientes, no se pierde.
- El servicio coordina los runs entre workers; cada worker puede escribir su propio archivo de pendientes.
- No se admite Cucumber con `scenarioLevelReporter: true`.
- Los reintentos a nivel de spec (`specFileRetries`) no se consolidan: un reintento que pasa sigue contando como `Failed`.

### Si Azure falla

- **Error transitorio** (red, 5xx, 429): se reintenta y, si no sube, el resultado queda en cola.
- **PAT inválido, vencido o sin permisos** (401, 403 o respuesta 203): el reporter deja de llamar a Azure en esa corrida, imprime un solo aviso y guarda todo en `azure-testruns-pending/`.

Agregue la carpeta al `.gitignore` de la suite:

```gitignore
azure-testruns-pending/
```

Cuando el problema esté resuelto, suba lo pendiente:

```bash
npx azure-testruns publish-pending [--dir <carpeta>]
```

Un archivo de pendientes se borra solo cuando todo lo que contiene subió. Los resultados cuyo Test Case no tiene punto en la suite del plan pasan a `unlinkable`: se conservan en el archivo (que no se borra) y no cuentan para el código de salida 1; corrija el vínculo en Azure. Si Azure responde 401 o 403, `publish-pending` detiene toda la publicación y deja intactos los archivos restantes.

## Tags de Gherkin

| Tag           | Dónde va            | Significado                                  |
| ------------- | ------------------- | -------------------------------------------- |
| `@plan-<id>`  | Feature o escenario | Test Plan de Azure                           |
| `@suite-<id>` | Feature o escenario | Test Suite dentro del plan                   |
| `@TC-<id>`    | Escenario           | Test Case de Azure (lo escribe `sync-cases`) |

El tag del escenario manda sobre el del feature.

```gherkin
@plan-1234 @suite-5678
Feature: Inicio de sesión

  @TC-9001
  Scenario: Ingreso con credenciales válidas
    When inicio sesión como "standard_user"
    Then veo el menú principal

  Scenario: Ingreso con contraseña incorrecta
    When inicio sesión con una contraseña incorrecta
    Then veo un mensaje de error
```

El segundo escenario aún no tiene `@TC-<id>`: `sync-cases` lo creará.

## Comandos

### `publish` (alternativa sobre Allure)

Publica una corrida ya terminada a partir de `allure-results`. Úselo para corridas pasadas o si no puede usar el reporter en vivo.

```bash
azure-testruns publish <dir...> [--configuration <nombre>] [--name <texto>] [--force] [--dry-run]
```

| Opción                     | Descripción                                                               |
| -------------------------- | ------------------------------------------------------------------------- |
| `<dir...>`                 | Una o más carpetas `allure-results` (se combinan, p. ej. una por usuario) |
| `--configuration <nombre>` | Configuración del plan, p. ej. `Android` o `iOS`                          |
| `--name <texto>`           | Nombre del run (por defecto `<paquete> · Plan <id> · <fecha>`)            |
| `--force`                  | Publica aunque ya exista un run con la misma huella                       |
| `--dry-run`                | Muestra lo que haría sin crear nada                                       |

Ejemplos:

```bash
azure-testruns publish allure-results
azure-testruns publish allure-results-1 allure-results-2 --dry-run
azure-testruns publish allure-results --configuration Android
azure-testruns publish allure-results --configuration iOS
```

Estados: `passed` pasa a `Passed`, `failed`/`broken` a `Failed`, `skipped` a `NotExecuted` y `unknown` a `Inconclusive`. Los escenarios sin tags `@plan`/`@suite`/`@TC` se informan como "sin vincular" y no se publican.

**Android / iOS.** Si el plan tiene una configuración por plataforma, use `--configuration Android` o `--configuration iOS` para ligar cada resultado al punto de prueba de esa configuración.

**Idempotencia.** Cada run lleva en su comentario una huella (`[azure-testruns:<huella>]`) calculada con los resultados y la configuración. Si se vuelve a publicar lo mismo, el plan se omite con un aviso. `--force` salta esta comprobación.

**Solo corridas oficiales.** Publique únicamente las corridas oficiales (por ejemplo, la del pipeline sobre `develop`), no las ejecuciones locales de depuración.

### `sync-cases`

```bash
azure-testruns sync-cases <dir> [--apply]
```

Recorre los `.feature` de `<dir>`. Por cada escenario con `@plan`/`@suite` y sin `@TC-<id>`, crea (o reutiliza, si ya existe un caso con el mismo título) un Test Case en Azure, lo agrega a la suite y escribe `@TC-<id>` en el `.feature`.

Sin `--apply` es una vista previa: no toca Azure ni los archivos e informa cuántos casos crearía. Al terminar imprime los totales: creados, reutilizados, crearía y omitidos (por motivo).

```bash
azure-testruns sync-cases features          # vista previa
azure-testruns sync-cases features --apply  # crea los casos y escribe los tags
```

**Regla de equipo.** `sync-cases --apply` se ejecuta solo desde un `develop` actualizado y por una sola persona. Los cambios de tags resultantes van en un PR.

## Uso en la suite

Script sugerido en el `package.json` de la suite:

```json
{
  "scripts": {
    "azure:publish": "azure-testruns publish allure-results"
  }
}
```

Paso de pipeline (Azure Pipelines). `continueOnError` evita que un fallo al publicar marque en rojo una corrida cuyas pruebas ya terminaron:

```yaml
- script: npm run azure:publish
  displayName: Publicar resultados en Azure Test Plans
  continueOnError: true
  env:
    AZURE_DEVOPS_PAT: $(AZURE_DEVOPS_PAT)
```

Si el pipeline define `BUILD_BUILDID`, el run se asocia a ese build; si define `CI_PIPELINE_URL`, se agrega al comentario del run.

## Códigos de salida

- `0`: terminó bien. Un `publish` con casos sin vincular o con errores de vínculo también devuelve `0`, pero los imprime.
- `publish-pending`: `1` si quedan resultados sin subir, runs sin cerrar, se ignoraron archivos inválidos o falta el PAT; `0` en otro caso (también si no había nada pendiente).
- `1`: error (falta el PAT, configuración inválida, Azure rechazó la petición, comando desconocido).

## Limitaciones conocidas

- Si dos escenarios de una misma suite tienen el mismo título, comparten un solo Test Case.
- Los escenarios marcados `@skip` también se crean como Test Case.
- Con WebdriverIO, un mismo caso ejecutado en dos workers puede quedar con dos resultados en el run.
- Los casos que agotaron los reintentos de subida quedan en pendientes hasta que se ejecute `publish-pending`.

## Desarrollo

```bash
npm test          # vitest
npm run typecheck # tsc --noEmit
npm run build     # compila a dist/
```
