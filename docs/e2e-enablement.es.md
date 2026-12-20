# Habilitar el backend E2E de navegador en otra máquina

> English: [e2e-enablement.md](e2e-enablement.md). Las dos versiones describen la misma identidad
> autorizada, y un test falla si alguna de las dos se desincroniza del código.

Cómo poner una máquina en condiciones de correr la validación independiente de navegador
(`dac-e2e`), y qué esperar cuando algo falla.

Está escrito para el caso real que motivó el backend: Clawcito orquesta desde el VPS y **delega en Claude
Code sobre Mac Mini Dev**, que es donde viven Codex, el CLI de DAC, los proyectos y los runs. Clawcito no
tiene acceso a la máquina donde se construyó y verificó la imagen, y el VPS sigue siendo solo orquestación:
no debe ejecutar código de desarrollo. Las mismas indicaciones sirven para cualquier otra máquina.

El paso 0 existe porque el primer preflight de Mac Mini Dev (2026-12-17) devolvió arquitectura y sistema
correctos pero sin Podman instalado, y se detuvo sin tocar DAC, imagen ni repositorios. Ese es el
comportamiento esperado: ante una precondición que falta, parar y reportar.

---

## Qué cambió en DAC

`main` quedó en `7990648` con dos PRs mergeados:

- **#20** — backend de aislamiento E2E de navegador para la validación independiente.
- **#21** — la identidad autorizada de la imagen pasó a ser el **digest publicado en el registry**.

Esto agrega un backend que corre recorridos de navegador (W3C WebDriver, Chromium headless) **dentro del
gate**, con identidad de runner propia (`dac-browser-e2e-validation`), separada del implementador, el
revisor, el validador y el aprovisionador de npm.

**No cambia nada de lo que Clawcito ya corre.** La sección del esquema entra al prompt solo cuando la tarea
tiene un comando `dac-e2e`; para cualquier otra tarea el prompt es byte a byte el mismo. Hay un test que
lo verifica.

---

## Precondiciones en Mac Mini Dev — verificar ANTES de nada

1. **Apple Silicon.** La imagen publicada es `arm64/linux` únicamente. En un Mac Intel no corre. Si Mac
   Mini Dev es Intel, **detenerse y avisar**: hay que publicar una imagen multi-arquitectura, no
   improvisar en esa máquina.
2. **macOS.** El backend solo se habilita en `darwin`. En otra plataforma devuelve `E2E_PLATFORM` y la
   validación queda BLOQUEADA, nunca se ejecuta sin aislamiento.
3. **Podman instalado**, con una máquina corriendo (`podman machine list` debe mostrar `Running: true`).
   La de la segunda Mac es `applehv`; el nombre no importa.

Comandos de verificación:

```
uname -m                      # debe decir arm64
sw_vers -productName          # macOS
podman --version
podman machine list
```

---

## Paso 0 — instalar Podman

### Precondición: la ruta importa

El backend busca el binario en **`/opt/homebrew/bin/podman`**, que es donde lo deja Homebrew en Apple
Silicon. Instalado por otra vía, el gate devuelve `E2E_PODMAN` y BLOQUEA la validación. Si en Mac Mini Dev
Podman terminara en otra ruta, **detenerse y avisar** en vez de improvisar enlaces simbólicos.

Verificar primero que exista Homebrew:

```
brew --version
```

Si no está instalado, **detenerse y avisar**. Instalar Homebrew es una decisión del dueño de la máquina,
no un paso de esta tarea.

### Instalación

```
brew install podman
```

### Crear e iniciar la máquina

Estos valores no son los de fábrica: son los de la VM verificada en la segunda Mac. La memoria por defecto
de Podman es 2048 MiB y Chromium headless anda justo con eso, así que conviene igualar lo probado.

```
podman machine init --cpus 2 --memory 3072 --disk-size 20 dac-builder
```

```
podman machine start dac-builder
```

`podman machine init` descarga la imagen base de la VM: usa red, y es provisioning, no validación. La
validación sigue corriendo siempre con `--network none`.

### Verificar

```
podman machine list
podman info --format '{{.Host.Arch}} {{.Version.Version}}'
which podman
```

Esperado: la máquina en `Running: true`, arquitectura `arm64`, y `which podman` devolviendo
`/opt/homebrew/bin/podman`.

### La versión de Podman

La imagen se construyó y publicó con **podman 5.2.0** en una VM `applehv` de 2 CPUs / 3072 MiB / 10 GiB.
Mac Mini Dev la aprovisionó con **podman 6.2.1** — una versión mayor de diferencia — y obtuvo el id
esperado, así que bajar y verificar la identidad no depende de la versión de Podman. Es coherente con el
diseño: el gate verifica la identidad de la imagen, no la herramienta que la trajo.

Lo que una versión más nueva todavía no demostró es **correr** el gate. Si allá falla un recorrido con la
identidad coincidiendo, la versión de Podman es un sospechoso razonable y hay que reportarla.

Recién después de esto, seguir con los pasos de abajo.

---

## Pasos

### 1. Actualizar DAC

Hacer `git pull` de `main` en el checkout de DAC que use Mac Mini Dev. Confirmar que quedó en `7990648`
o posterior.

### 2. Bajar la imagen autorizada

El paquete es **público**: no hace falta `podman login` ni ninguna credencial.

```
podman pull ghcr.io/leonardovalderas/dac-e2e-runner@sha256:aa9000b02734a1459dca21100a8dc87317e3bdc3fc41a8fccfcb27bc50c684c5
```

### 3. Verificar la identidad

```
podman image inspect ghcr.io/leonardovalderas/dac-e2e-runner@sha256:aa9000b02734a1459dca21100a8dc87317e3bdc3fc41a8fccfcb27bc50c684c5 --format '{{.Id}}'
```

Tiene que imprimir **exactamente**:

```
51bc858ee141bb570b3872d7f359246cffc7be2135012482ce57dfae5cd65e05
```

Si no coincide, **detenerse**. No reconstruir la imagen para "arreglarlo": reconstruir no reproduce esta
identidad (medido: un rebuild sin cache da otro id). Avisar y esperar indicaciones.

---

## Cómo se usa en una tarea

Una tarea que quiera evidencia de navegador necesita dos cosas en su contrato, **por la vía autorizada**
(`dac sdd apply`, con su envelope y su recibo), nunca editando el JSON a mano:

1. El archivo de recorridos declarado en `scope.allowed_paths` y en los `paths` de la tarea.
2. Un comando en `validation_commands` con esta forma exacta:

```
dac-e2e --app <directorio-del-build> --spec <ruta-del-spec>
```

Ambas rutas son **relativas al workspace**. El backend no acepta rutas absolutas, ni `..`, ni otros flags:
argv se reconstruye desde partes validadas y nunca se pasa tal cual a podman.

Si la app necesita build, el comando de build va **antes** en la lista (`npm run build`, por ejemplo), para
que `dist` exista cuando corra el navegador.

El esquema del archivo de recorridos viaja en el prompt del implementador cuando existe ese comando, así
que el implementador sabe qué forma debe tener. Las operaciones disponibles son: `navigate`, `tap`, `keys`,
`resize`, `expect_display`, `expect_no_hscroll`, `expect_buttons`, `expect_focused`.

---

## Comportamiento esperado ante fallas (todo falla cerrado)

| situación | resultado |
|---|---|
| imagen ausente o id distinto | `E2E_IMAGE`, validación BLOQUEADA, dice qué bajar |
| plataforma no soportada | `E2E_PLATFORM`, BLOQUEADA |
| podman ausente | `E2E_PODMAN`, BLOQUEADA |
| comando de navegador sin backend | `NO_BROWSER_BACKEND`, BLOQUEADA — nunca salteado |
| spec inválido | el runner devuelve error estructurado con los problemas y su ubicación |

En ningún caso se ejecuta el comando por fuera del aislamiento.

---

## Límites — qué NO evidencia este backend

Un navegador headless no prueba nada de esto, y el gate lo declara explícitamente en cada criterio
(`browser_journeys_not_evidenced`):

dispositivos físicos · tecnología de asistencia real · zoom real del navegador · teclados físicos ·
publicación HTTPS · logs del proveedor de hosting · evaluación legal · ensayo de rollback · mantenimiento

Esos criterios quedan **UNVERIFIED** aunque todos los recorridos pasen. No deben cerrarse con evidencia
automatizada.

---

## Prohibido

- Agregar `--no-sandbox` a Chromium por ninguna razón. Si algo falla, falla cerrado.
- Agregar `--cap-drop ALL` al contenedor: rompe el sandbox propio de Chromium (medido:
  `Check failed: sys_chroot(...) == 0`). El contenedor ya corre con `CapEff 0`, `CapPrm 0`,
  `NoNewPrivs 1` y seccomp activo.
- Reconstruir la imagen para resolver un mismatch de identidad.
- Borrar la versión autorizada del registry: el gate bloquearía en todas las máquinas.
- Modificar o limpiar worktrees y runs auditados.
- Declarar una tarea completa porque los recorridos pasaron, sin revisión independiente.

---

## Qué reportar de vuelta

1. Arquitectura y versión de macOS de Mac Mini Dev.
2. El id que devolvió el `podman image inspect` (coincide o no).
3. Si se corrió un `dac review` sobre una tarea con comando `dac-e2e`: el id del review, el
   `validation_result` y el bloque `backends` del record de validación.

---

## Qué está verificado y qué no

En la máquina que construyó y publicó la imagen: con toda copia local borrada el gate BLOQUEA y nombra qué
bajar; tras `podman pull` por digest el id es idéntico; y 25 de 25 recorridos de referencia pasan **contra
la imagen bajada**, no contra la construida. El acceso anónimo al registry está confirmado.

En una segunda máquina (Mac Mini Dev, arm64, macOS 27.3, podman 6.2.1, 2026-12-20): con Podman recién
instalado y sin construir nada ahí, `podman pull` por digest devolvió el id esperado. **El aprovisionamiento
en una segunda máquina está verificado.**

No verificado: correr el gate en esa segunda máquina. No se ejecutó allá ningún `dac review` con comando
`dac-e2e`, así que no existe un record de validación suyo. El aprovisionamiento prueba que el artefacto
llega intacto; no prueba que Chromium headless corra con los recursos de esa VM, ni que el binario esté
donde el backend lo busca.
