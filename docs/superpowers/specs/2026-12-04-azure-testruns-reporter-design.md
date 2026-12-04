# Diseño v2: `azure-testruns` como reporter en vivo

Fecha: 04/12/2026. Reemplaza el enfoque 1 del diseño original
(`2026-12-04-azure-testruns-design.md`) en lo que dice aquí; lo demás de ese
documento sigue vigente (intención, tags `@plan`/`@suite`/`@TC`, `sync-cases`,
configuración, PAT, convenciones).

## Qué cambia y por qué

El usuario decidió que el registro funcione como **reporter** de cada suite,
no como un comando que se ejecuta después. Los resultados se suben **en vivo**,
mientras corre la suite, y el paquete debe **resistir fallos de Azure o del PAT**
sin romper la corrida y sin perder resultados.

## Decisiones del usuario

- Reporter para Playwright y para WebdriverIO, configurado en cada suite.
- En vivo: el run se crea al empezar (`InProgress`), cada resultado se sube al
  terminar su prueba y el run se cierra al final.
- Si Azure o el PAT fallan y los reintentos no alcanzan: los resultados se
  guardan en un archivo local y se suben después con
  `npx azure-testruns publish-pending`. La corrida de pruebas nunca falla por
  esto.

## Comportamiento

### Activación (solo corridas oficiales)

El reporter queda siempre en la configuración, pero **solo escribe en Azure si
`AZURE_TESTRUNS=on`**. Sin esa variable no hace nada (ni red ni archivos), así
las corridas de desarrollo no entran en las métricas. Las regresiones y los
pipelines la activan. *(Decisión del diseñador: mantiene la decisión previa de
publicar solo corridas oficiales.)*

### Ciclo de vida

1. **Inicio de la corrida:** lee la config y el PAT. Si falta el PAT o la
   config, avisa una vez y pasa a modo "guardar localmente".
2. **Primera prueba de un plan:** crea el run de ese plan (`POST test/runs`,
   `automated: true`, `state: InProgress`, sin points), con nombre
   `<paquete> · Plan <id> · <fecha y hora>` y la huella/enlace de CI en el
   comentario, como en v1.
3. **Fin de cada prueba (intento final):** busca el point del caso en su suite
   (con la configuración, ver abajo) y agrega el resultado al run
   (`POST test/Runs/{run}/results` con `testPoint`, `testCase`, `outcome`,
   fechas, duración, error y pasos fallidos truncados como en v1), luego
   adjunta la captura si falló.
   - Reintentos de Playwright: solo se sube el **último intento**.
   - Varias pruebas del mismo caso en el mismo run (filas de un Outline,
     copias): el primero crea el resultado; los siguientes lo **actualizan**
     (`PATCH`) con el peor estado (`Failed` si alguno falla) y agregan su
     línea al comentario. Mismo criterio que v1.
4. **Fin de la corrida:** sube lo que quede en cola, cierra cada run
   (`Completed`). Si quedaron resultados sin subir, el run se deja
   `InProgress` y se guarda el archivo de pendientes (ver abajo).

### Manejo de errores y reintentos

- **Errores transitorios** (red, 429, 5xx): los reintenta el cliente HTTP
  (ya existe: 3 reintentos, `Retry-After`; POST solo en 429). Si aun así
  falla, el resultado queda **en cola** y se reintenta al terminar la
  siguiente prueba y al final de la corrida.
- **PAT inválido, vencido o sin permisos** (401, 403, 203/HTML): se abre el
  **corte**: no se hace ninguna llamada más a Azure en esa corrida, se avisa
  una sola vez con un mensaje claro y todo lo pendiente va al archivo local.
- **Caso sin point** (TC que no está en la suite o sin esa configuración) o
  **escenario sin vínculo**: no se reintenta; se lista en el resumen final.
- **Nunca** se lanza una excepción hacia el framework: todos los errores del
  reporter se capturan; la corrida termina con el mismo resultado que tendría
  sin el reporter. Nunca se escribe el PAT.
- Resumen al final: runs con su URL, resultados subidos, pendientes guardados,
  sin vínculo y errores de vínculo.

### Archivo de pendientes y `publish-pending`

- Carpeta `azure-testruns-pending/` en la raíz de la suite (se agrega al
  `.gitignore` de cada suite), un archivo JSON por corrida con: plan, id del
  run si se llegó a crear, configuración, y cada resultado pendiente con sus
  datos y la ruta de la captura.
- `npx azure-testruns publish-pending [--dir azure-testruns-pending]`: por cada
  archivo, crea el run si no existe, sube los resultados pendientes con las
  mismas reglas, cierra el run y **borra el archivo solo si todo subió**.
  Si vuelve a fallar, el archivo queda para el próximo intento.

### Configuración (plataforma)

- Playwright: configuración por defecto de la suite, o la que indique la
  opción `configuration` del reporter.
- WebdriverIO: la configuración sale de la capability `platformName`
  (`Android`/`iOS`) del worker, con un mapa opcional en las opciones del
  reporter (`{ android: 'Android', ios: 'iOS' }`). Así cada plataforma queda
  separada, como se decidió.

## Integración por framework

### Playwright (`web_infocorp`)

```ts
reporter: [
  ['list'],
  ['allure-playwright', { … }],
  ['azure-testruns/playwright', { configuration: undefined }],
]
```

- Implementa la API `Reporter` de Playwright (`onBegin`, `onTestEnd`,
  `onEnd`). Los tags salen de `test.tags` (playwright-bdd ya los pone, con los
  del feature y los del escenario). Corre en el proceso principal: un solo
  estado.
- `onEnd` espera a que la cola termine (con un tope de tiempo) antes de
  devolver.

### WebdriverIO (`app_infocorp`)

```ts
import AzureTestRunsService from 'azure-testruns/wdio-service';
import AzureTestRunsReporter from 'azure-testruns/wdio-reporter';

services: [[AzureTestRunsService, {}]],
reporters: [[AzureTestRunsReporter, {}]],
```

- WebdriverIO corre un reporter por worker, así que hace falta coordinar:
  - El **servicio** (proceso lanzador) crea al inicio un **registro de runs**
    en un archivo temporal compartido y, al final (`onComplete`), cierra los
    runs y junta los pendientes en un solo archivo.
  - El **reporter** (en cada worker) sube los resultados de sus escenarios.
    Para el run de un plan usa el registro: el primero que lo necesita lo crea
    y lo anota (con bloqueo de archivo); los demás lo reutilizan.
- Los tags salen de los tags del escenario de Cucumber que recibe el reporter.

## Qué se reutiliza de lo construido

Cliente HTTP con reintentos y errores (`client.ts`), tags (`links.ts`),
API de runs, points y capturas (`test-runs.ts`), validación segura de
capturas (`reader.ts` → se extrae a un módulo propio), truncado y armado del
comentario (`publish.ts`/`combine.ts`), `sync-cases` completo. El comando
`publish` sobre Allure **se mantiene** como alternativa para publicar una
corrida ya hecha. *(Decisión del diseñador: ya está probado y sirve para
cargar regresiones pasadas.)*

## Nuevo en la API

- `addResults(client, runId, results)`: `POST test/Runs/{run}/results`
  con `testPoint: { id }`, `testCase: { id }`, `outcome`, fechas, etc.
- `updateResults` existente para el caso de varias pruebas del mismo caso.

## Verificación

- Pruebas unitarias con Azure simulado: ciclo completo en vivo, último intento
  de Playwright, varias pruebas del mismo caso, cola y reintento, corte por
  PAT inválido (no más llamadas, archivo de pendientes), `publish-pending`
  que sube y borra, y que lo deja si falla; reporter sin `AZURE_TESTRUNS=on`
  no hace nada; ninguna excepción llega al framework.
- WebdriverIO: prueba del registro de runs con dos "workers" simulados.
- Prueba real (con OK del usuario) en `PruebaQA1`/`PruebaQA2`, incluida una
  corrida con un PAT inválido para ver el archivo de pendientes y luego
  `publish-pending`.

## Lo que queda al constructor

Tope de tiempo de `onEnd`, formato del resumen, nombre exacto de los archivos
de pendientes, detalles del bloqueo de archivo.
