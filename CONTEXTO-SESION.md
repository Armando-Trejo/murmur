# Contexto para retomar MURMUR (sesión «seguimiento mkt», 24 nov 2026)

Léelo primero si continúas MURMUR en otra PC u otra sesión. El detalle técnico de cada versión está en [CONTINUAR-MURMUR.md](CONTINUAR-MURMUR.md), en las secciones de la 2.8.0 a la 2.14.0.

## Cómo trabaja el dueño del proyecto
- Todo en español. Cada encargo termina con un resumen de 2 a 5 líneas: qué quedó, qué falta y qué depende de él.
- Muchas veces escribe desde el celular. Los APK se le entregan como archivo en el chat para descargarlos desde ahí.
- Antes de decir «listo»: revisión crítica con capturas reales del teléfono o la vista previa en alto de celular, sin encimados ni textos que no se lean, y la acción principal clara. Que compile no basta.
- La calidad visual debe ser premium, moderna y fácil de usar, sin ser experimental.
- No escribir contraseñas en formularios. Las sesiones de YouTube Music y Spotify las inicia él en el teléfono.
- No inventar resultados: lo probado en el teléfono se dice como probado, y lo demás como no verificado.

## Estado actual: 2.29.1 (code 57)
- **Aviso al entrar** (`src/core/entryNews.ts`, `src/components/News.tsx`, hoja `news`): al abrir MURMUR o volver a ella se dice una sola cosa por visita. Primero, si hay una versión más nueva, con lo que trae y «Actualizar ahora»; si no, lo que trae la versión instalada, una vez por edición. En un teléfono nuevo sale al terminar la bienvenida.
  - **Cuándo espera:** con otra hoja, el reproductor, la búsqueda, la voz, el modo auto o la bienvenida abiertos. Un enlace de JAM va primero.
  - **Versión nueva** (`updates.ts`): se pregunta a GitHub en cada entrada, como máximo cada 15 min, y solo cuenta si contestó. Lo encontrado se guarda (`murmur.updateKnown`), así que la siguiente entrada lo sabe sin red. «Ahora no» lo deja para el día siguiente (`murmur.updateOffered`) y queda una tarjeta en Inicio y en Opciones hasta instalarla.
  - **Los puntos de la hoja salen de las notas del release:** el texto en negritas de cada viñeta, los primeros cuatro. Hay que escribir las notas con ese formato y lo más importante arriba.
  - **En cada versión con algo nuevo:** cambiar `EDITION` en `Guide.tsx` y poner `brief` solo a los pasos nuevos (tres como máximo).
  - La 2.29.0 y las anteriores conservan su aviso viejo: 25 s después de abrir y una revisión cada 12 h. No se puede cambiar a distancia.
  - Una hoja que sale sola (novedades, enlace de JAM) recibe el foco ella misma, no su primer botón: si no, Android pinta un anillo en la «X».
- **«Hecho para ti» sin cuentas:** cuando ya se intentó y no hay con qué mezclar, lo dice; antes se quedaba con los cuadros de carga.

## Antes: 2.29.0 (code 56)
- **La canción que ya empezó se baja completa** (`WholeSongLoadControl.kt`, `MediaCache.complete`): en Wi‑Fi, desde el primer momento; en datos móviles, la actual a los 5 s y la siguiente al minuto o a la mitad. El tope es la memoria del teléfono (12, 16 o 28 MB por canción), así que una mezcla de más de unos 13 a 25 minutos no cabe entera. Con datos móviles, lo que dura más de 10 minutos se baja de 5 en 5 minutos (`sparing`), para que abrirlo un momento no cueste más que una canción. Antes solo se cargaban de 45 a 90 s y al irse la señal quedaba en silencio.
- **Seguir sin señal** (sección «Music without signal» de `HybridMediaService.kt`, `OfflineReserve.kt`, `src/core/reserve.ts`): cuando lo siguiente no está en el teléfono y no hay red, o la red existe pero no trae datos, el servicio pone la música guardada que más se escucha. La canción cortada antes de la mitad vuelve después; al regresar la señal, la cola sigue donde iba.
  - **Quién decide:** los cambios automáticos, la notificación, el auto y los audífonos los resuelve el servicio y avisa con `onQueueCovered` (quitar `remove` antes de insertar `add`); lo que la persona elige en pantalla sin red lo resuelve la web con `Audio.pickKept`. En una JAM ajena está en pausa (`hold`).
  - La reserva son canciones ya bajadas o completas en la caché; no descarga nada por su cuenta. Para saber qué se escucha más, cuenta como oída una canción pasada con «Siguiente» después de la mitad (`reserve.ts`).
  - **Red que dice estar y no trae datos:** el servicio lo nota porque el audio deja de llegar; al elegir una canción, la web pregunta a los 6 s con `Audio.networkReaches` (respuesta en 4 s como máximo: el límite de una petición de OkHttp no cubre la búsqueda del nombre del servidor, que sin datos tardó de 6 a 19 s, y por eso `reaches` pregunta en un hilo aparte) y, si no llega nada, pone una guardada sin esperar los 30 s. El silencio se cuenta por canción pedida (`silentFor`): sin eso, la guardada recién puesta heredaba el silencio de la anterior y se saltaba.
  - **Al volver la señal** se responde enseguida: `OpenConnections` (`NetworkState.kt`) cierra las conexiones que murieron con la red, y `NetworkState.reaches` suelta las que quedaron abiertas cuando la red no contesta. Antes la primera búsqueda podía quedarse 35 s esperando sobre una de ellas. El servicio olvida además lo que falló sin señal (`unreachable`, `starving`, `preloadRetryAt`) y pide en ese momento la siguiente de la cola; si no, podía entrar otra guardada cuando la señal ya había vuelto.
  - **Conexión compartida (HTTP/2):** todas las peticiones a un sitio van por la misma. Si una quedó esperando mientras no pasaban datos, esa conexión reintenta cada vez más tarde (hasta 13 s) y arrastra a las nuevas. Regla en `OpenConnections` (escucha e interceptor de red de `NativeNetwork.client`): donde alguien lleva 3 s esperando, sea la respuesta o el resto de ella, y no llega nada para nadie, no entra nadie más (`RealConnection.noNewExchanges`, de OkHttp 4.12: revisar al cambiar de versión). No se corta lo que ya venía en camino. Contar solo hasta que empieza la respuesta no basta: una página que se quedó a la mitad dejaba la conexión como buena y la siguiente búsqueda tardaba 11 s.
  - Se apaga en Opciones, «Sin conexión», «Seguir sin señal» (junto a «Descargas inteligentes»).
- **Video de fondo** (`LoopClip.kt`, `src/core/loopClip.ts`, `src/components/PlayerClip.tsx`, `src/playerClip.css`): de 5 a 9 s del video de la canción, sin sonido y en loop. Se baja solo con el reproductor grande a la vista, se guarda en `cacheDir/clips` (40 MB) y se detiene al ver la letra, al deslizar hacia la cola y con la app en segundo plano. Con ahorro de batería o animaciones apagadas se queda la portada. Ajuste en Opciones: Siempre, Solo con Wi‑Fi o Nunca (`murmur.playerVideo`).
  - **Qué video se usa** se decide una vez cada dos meses por canción (`clip:v1:<id>`): primero su propia subida; si es una imagen fija, hasta dos videos oficiales de la búsqueda. Las subidas automáticas («Artista - Topic») y los videos con la letra escrita no se usan: se busca directo el oficial y, si no hay, se queda la portada (un verso fijo en pantalla no coincide con lo que se canta). Si la subida no nombra al artista se busca con el nombre del canal. En una muestra de 40 canciones, medida antes de dejar fuera los videos con letra, 37 tuvieron video en movimiento.
  - **Teléfono que no alcanza:** si pierde más del 40 % de los cuadros dos veces seguidas vuelve la portada; lo intenta de nuevo a los 10 minutos y, si pasa otra vez, hasta reiniciar la app.
  - **El Canvas de Spotify no está en su API oficial.** No usar los servicios que lo extraen: no son oficiales y probablemente van contra sus términos.
- **Toques rápidos en las pestañas** (`viewTransition.ts`): mientras dura la transición, las barras no reciben toques; ahora un toque la termina y cuenta. Antes se perdía el segundo si llegaba en menos de medio segundo.
- **Hoja que no se quitaba de la página** (`HomeEditor.tsx`): framer-motion 11 registra en `AnimatePresence` cada `Reorder.Item` y no lo borra al desmontarlo; si la lista cambia con la hoja abierta, la hoja nunca se retira al cerrarla. La lista va dentro de `PresenceContext.Provider value={null}`.
- **Siempre hay un botón de pausa a la vista** (`PlayerTop.tsx`, `v228.css`): cuando la fila de controles va a la mitad bajo la cabecera, la cabecera pasa a la canción con su propio botón y la fila entera se desvanece. Antes había un tramo sin ninguno de los dos. El observador mide el alto de la cabecera y lo vuelve a medir si cambia el tamaño (plegables).
- **El minirreproductor y las pestañas son casi opacos** (`v28.css`): el desenfoque no se aplica en todos los WebView y el texto de atrás se leía a través.
- **Qué suena sin señal, a la vista:** la cabecera del reproductor dice «Sin señal» mientras no haya red («Guardada» si ya volvió y suena una de la reserva) y la barra de Inicio, «Sin conexión · Suena tu música guardada».
- **Portadas sin señal** (`Covers.kt`, `MainActivity.keepSeen`, `src/core/artwork.ts`, `Cover.tsx`): YouTube marca sus portadas como viejas a las 2 horas y, pasado ese rato, ni el WebView ni la notificación las usaban sin red (6 de 12 en gris en Inicio).
  - *Notificación, pantalla de bloqueo, visualizador y widget:* `Covers` las guarda en `cacheDir/covers` (40 MB). Trae por adelantado la de la siguiente canción y, solo con red sin medir, las de la reserva.
  - *En pantalla:* sin ninguna red el WebView pasa a `LOAD_CACHE_ELSE_NETWORK` y al volver a `LOAD_DEFAULT`. `coverSources` prueba al final los otros tamaños de la misma portada; si se quedó con uno menor por falta de señal, lo cambia por el bueno cuando la señal vuelve.
  - *Portada que tarda:* una imagen pedida en el instante en que vuelve la señal puede quedarse esperando sin dar error (medido: 232 s; lo común, de 5 a 11 s) y dejaba un cuadro vacío. Lo que espera es la búsqueda del nombre del servidor (DNS), y mientras la red no pasa datos no contesta nada del teléfono: ni el navegador, ni otro servidor, ni una petición nativa (8 de 9 veces). Por eso: (1) si tarda más de 0.6 s, el cuadro muestra las ondas de MURMUR (`img.cover:not([data-seen])` en `v27.css`; `Cover` pone `data-seen` cuando llega la imagen); (2) si una portada a la vista no llega en 4 s, `standIn` la pide con otro nombre de YouTube (`img.youtube.com`) y 2 s después en el siguiente tamaño, y muestra la primera que llegue (con cortes forzados rescató 5 de 11); la buena la reemplaza cuando aparece. La atorada no se cancela: con una red lenta solo viene despacio, y pedir otra vez la misma dirección se une a la que ya está atorada.
- **Letra sin señal:** dice «La letra aparece cuando vuelva la señal.» y se pide sola al volver; antes ofrecía «Reintentar», que no podía funcionar.
  - **Lo que se pide en cuanto vuelve la señal puede quedarse colgado, no fallar:** medido, el teléfono avisa que hay red cerca de 1 s antes de que pase algo por ella, y una petición hecha en ese lapso tardó de 5 a 8 s sin contestar. Por eso, en la web la señal cuenta como vuelta 1.2 s después (`src/core/signal.ts`, `watchSignal`; usarlo en lugar de escuchar `online`) y la letra se vuelve a pedir con tope propio en el primer intento (`src/core/insist.ts`).
- **Pantallas táctiles:** el último botón tocado se quedaba con el fondo de «pasar el cursor». Los `:hover` de botones van dentro de `@media (hover: hover)`.
- **Etiquetas «HOY» y «SEMANA» de «Hecho para ti»** (`.blend-badge` en `v28.css`): no tenían estilo y la flecha de reproducir las tapaba.

## Antes: 2.28.2 (code 55)
- **Reproductor:** al bajar, lo que pasa bajo la cabecera se desvanece y ya no se encima con sus botones (`src/v228.css`). Los avisos salen arriba mientras el reproductor está abierto, sin tapar los controles (`src/v225.css`).
- **Video de presentación:** proyecto de Remotion en `video/` (carpeta local, fuera del repositorio).

## Antes: 2.28.1 (code 54)
- **Corrección urgente:** en la 2.28.0 el inicio tapaba Buscar, Biblioteca y Opciones, porque `display: flow-root` de `.home-provider-region` anulaba el atributo `hidden`. Ahora `[hidden]` siempre gana (`src/v228.css`), con prueba en `hiddenPages.test.ts`.
- **Guía «Cómo usar lo nuevo»** (`Guide.tsx`): fila fija en Opciones → Tu MURMUR. La tarjeta de Inicio (`murmur.guide`) se quitó en la 2.29.1: lo nuevo sale solo al entrar.
- **Opciones** lleva engrane y nombre en la barra; antes eran tres puntos sin texto.
- Antes de publicar, recorrer todas las pestañas en la versión compilada y comprobar qué se ve en cada una, no solo la pantalla que cambió.

## Antes: 2.28.0 (code 53)
- **Inicio editable** (`src/core/homeLayout.ts`, `src/core/homePicks.ts`, `src/components/HomeSections.tsx`, `src/components/HomeEditor.tsx`): diez secciones que se ordenan y se ocultan, cuatro estilos listos («MURMUR», «Como YouTube Music», «Como Spotify», «Esencial») y «El tuyo». Se guarda en `murmur.homeLayout` y entra al respaldo. Una sección nueva en una versión futura llega oculta para no mover el Inicio de nadie. Se abre con el icono de cuadros de la barra, al final de Inicio y en Opciones.
- **`HomeFeed.tsx` ahora es `ProviderFeed`**, uno por proveedor. Al pedir una carátula `medium` se usa el cuadro de 720p de YouTube y, si no existe, el de siempre.
- **Reproductor** (`PlayerLyrics.tsx`, `PlayerTop.tsx`, `src/v228.css`): la letra y la cola siguen debajo al deslizar. La vista previa de la letra avanza sola, pero no recibe el deslizamiento: el dedo siempre mueve la página y llega a la cola. La letra completa se abre tocándola.
- **Textos quitados:** la fuente repetida bajo el título y «Mejor calidad disponible».
- **Visualizador de bloqueo** (`LightField.kt`, `AuraStageView.kt`): luz con los colores de la portada y una onda por golpe; sombreador AGSL en Android 13+ y versión de procesador en los anteriores. Sustituye a `DotMatrix` y `LiquidField`.
- `scripts/experience-qa.mjs` está obsoleto desde la 2.5.1: busca elementos que ya no existen.

## Antes: 2.27.0 (code 52)
- **La JAM es el reproductor de la app** (`src/core/jamPlayer.ts`): al ser invitado, `player` (`AudioOrchestrator.ts`) muestra y controla el teléfono anfitrión; `ownPlayer` es siempre la música propia. Mini reproductor, reproductor completo, cola, letra, voz y cualquier canción que se toque actúan sobre la JAM. Ya no hay franja ni pantalla aparte (`JamStrip` y `JamRoom` se quitaron); la hoja de la JAM solo dice quién eres y permite salir.
- **DJ y demás invitados:** el DJ pausa, salta, adelanta y lo que toca suena; los demás añaden a la cola. Adelantar exige que el anfitrión también tenga 2.27 (`seek: 1` en el estado).
- **El enlace abre la app** (App Links): `autoVerify` en el manifiesto y `https://armando-trejo.github.io/.well-known/assetlinks.json`, en el repositorio público `Armando-Trejo/Armando-Trejo.github.io`. **No borrar ese repositorio**; si cambia la llave de firma, hay que cambiar la huella ahí. La página de invitados además intenta abrir la app una vez por visita.
- Con nombre ya guardado, el enlace entra directo al reproductor; la primera vez pide el nombre.

## Antes: 2.26.0 (code 51)
- **Descargas de playlists, álbumes y canciones** (`src/core/downloads.ts`, `src/components/Downloads.tsx`): una sola cola guardada en `downloads.queue`; sigue sola al volver la señal o al abrir MURMUR. Las de Spotify bajan su versión de YouTube y siguen siendo canciones de Spotify. Descargar no marca la canción en Guardadas.
- **Parte nativa** (`OfflineDownload.kt`, `DownloadService.kt`): baja por bloques de 1 MB, renueva el enlace en el mismo byte y mantiene viva la descarga con una notificación propia (canal «Descargas»).
- **La cola toca el archivo** aunque la canción se haya puesto antes de descargarla (`AudioOrchestrator.setDownloads`); si el archivo ya no está, abre en línea.
- **Quitar** una descarga borra el archivo solo si ninguna otra canción lo usa, y las descargas inteligentes no la vuelven a bajar.
- **Sin verificar en el teléfono:** la notificación de descarga, seguir con la pantalla apagada y la descarga real desde la app.

## Antes: 2.25.0 (code 50)
- **Entrar a una JAM desde la app** (`src/core/jamGuest.ts`, `src/components/JamGuest.tsx`): botón JAM en la barra de arriba → escanear el código (cámara propia, `jsqr`), pegar el enlace o abrirlo. Habla el mismo protocolo que la página web por los servidores MQTT públicos; en la misma red sin internet va por `Jam.guestRequest`. Al entrar se pausa lo propio, y guardar una canción la deja en la biblioteca de ese teléfono. La página web ofrece «Abrir en MURMUR».
- **Conectar cuentas en la bienvenida** (`src/core/accounts.ts`): la bienvenida y Opciones comparten el mismo trabajo (abrir, esperar, importar, error), así que no pueden comportarse distinto. La ventana de sesión (`LoginSheet.kt`) se cierra sola en cuanto hay sesión.
- **Componentes propios** (`OwnControls.kt`): barra de canción, avisos y ventana de sesión hechos en casa; fuera `SeekBar`, `Toast`, `Dialog` con título, selector de color, `<select>` y la barra de volumen del sistema.
- **Se pausaba sola** (cuatro causas, encontradas leyendo el código): una siguiente que no abría pausaba todo (`goOnWithout`); la cola nativa vacía al terminar una canción (`advanceNative`); el final de una canción de Spotify Web que no se avisaba (`endTold`); y errores de fuente o falta de señal al abrir, que ahora buscan otra versión o esperan la señal.
- **Hallado en el teléfono:** «Salir de la JAM» volvía a entrar sola si se había abierto por enlace (la hoja que se cierra ya no cambia: `useIsPresent` en `JamPanel`), y el foco inicial de las hojas cerraba el teclado del nombre.
- **Sin comprobar en un teléfono:** la lectura del código con la cámara (el permiso sí se pide) y las cuatro causas de pausa, que no se reprodujeron.
- **Tocar una canción de la cola** descarta las de en medio y carga nuevas; se quedan las que añadió una persona (`jamGuest`, `userQueued`), en la app y en la JAM.
- **Probar la JAM sin otro teléfono:** `node scripts/dev/jam-falsa.mjs` hace de anfitrión por los servidores reales y escribe el enlace.
- **Vite ya no vigila `android/`:** el servidor de vista previa bloqueaba carpetas y Gradle fallaba con «Permission denied».

### 2.24.1 (code 49, sin publicar aparte: va dentro de la 2.25.0)
- **«Ok MURMUR» responde al momento.** El detector confirma la frase en cuanto salta (`FIRST_LOOK`) y otra vez a los 0.4 s si era pronto (`LAST_LOOK`); las dos transcripciones de `WakeCheck` corren a la vez. Medido en el MTN-NX3 con voces sintetizadas: de 0.73 s a 0.29 s de mediana a distancia normal.
- **El micrófono ya no se suelta** (`WakeCommand.kt`): la misma grabación sigue y se pasa por una tubería al reconocedor de Google (`EXTRA_AUDIO_SOURCE`, Android 13+), así que se puede decir «Ok MURMUR, pon…» de corrido. Con audio propio, Google entrega el texto final como último parcial y `onResults` llega vacío. Abrir una sesión justo después de cerrar otra da error 11: se esperan 250 ms y el audio queda guardado. Con otro reconocedor o sin internet sigue el camino anterior.
- **Pitido** (`ListeningCue.kt`): sale por el canal del asistente, que sigue el volumen de la música. Antes iba por el de sistema y con el teléfono en silencio no sonaba.
- **Medir la voz sin tocar la MURMUR del dueño:** compilar con `-PtestSuffix=.bench`, instalar al lado y `adb shell am instrument -w -e step synth|run|hits|whole|command com.personal.murmur.bench/com.personal.murmur.BenchInstrumentation`. No usa el micrófono ni suena. `whole` mide el pitido y la orden; `run`, aciertos y falsos. Desinstalar al terminar.
- **JAM:** el botón de reproducir sale solo con el cursor, centrado en la carátula.

### 2.24.0 (code 48)
- **JAM, el DJ toca y suena**: tocar una canción (resultados o cola) la reproduce si el invitado es DJ; los demás solo añaden. La app avisa a la página con `play: 1` en el estado; sin eso (apps viejas) la página se comporta como antes.
- **JAM, búsqueda** (`src/core/jamSearch.ts`): `rankSearch` reconoce al artista aunque venga mal escrito («505 artic»), pone primero lo suyo, endereza las subidas con título y artista invertidos y manda al final covers, karaokes, aceleradas y en vivo que nadie pidió. Si a Spotify le faltó la canción por el error de escritura, `correctedSearch` pregunta otra vez. Antes se alternaban las tres fuentes por turnos sin comparar.
- **Cola de 30** (`QUEUE_MIN` en `continuation.ts`): siempre al menos 30 canciones afines por delante.
- **Cortes**: búfer de 45/90 s; sin señal se espera hasta 10 min y la canción sigue donde iba (`NetworkState.kt`, `waitForNetwork`); YouTube sigue sonando hasta que Spotify entra (`carryUntilSpotify`, `leadIntoSpotify`). Pausar mientras se espera la señal cancela la espera, y al reproducir sigue en el mismo segundo. Un enlace que YouTube rechaza a media canción (403) se renueva sin que se oiga (`AudioRangeDataSource.kt`). Si el reproductor web de Spotify pide el audio tarde, la canción de YouTube recién elegida no se queda en pausa (`takeFocusBack`). De YouTube a YouTube queda el silencio de abrir la siguiente (1.5 a 2 s medidos en la 2.23.1).
- **Alternar YouTube ↔ Spotify** (`otherSource.ts`, `blockedUploads.ts`): si YouTube no deja abrir una subida (`AUDIO_BLOCKED`), MURMUR busca la misma canción en Spotify y luego en otras subidas; si no está, sigue con la siguiente. La subida bloqueada se recuerda 7 días, y las 4 próximas de la cola se cambian antes de su turno. Si Spotify falla, suena la versión de YouTube. Antes el plan B no se activaba cuando fallaba al abrir y la canción se quedaba en «Reintentar».
  - El reemplazo debe ser del mismo artista. Si la subida no dice de quién es («Beretta», canal «fresh music»), `identify` lo averigua con otras subidas del mismo título y duración; con un título de una sola palabra y sin artista, pasa a la siguiente antes que poner la canción de otro.
  - Para probar una subida: `ExtractorNetworkSmokeTest.whyASongDoesNotOpen` con `MURMUR_VIDEO_IDS`. `EMNlttmUbyI` estaba bloqueada el 16 dic 2026.

### 2.23.1 (code 47)
- **QR de la JAM estándar** (`src/core/qr.ts`): cuadros negros sobre blanco, margen de 4 y sin logo encima. El anterior (puntos redondos, esquinas moradas y logo al centro) no lo leía OpenCV en ninguna de 20 pruebas; este pasa las 20. No volver a decorarlo: la marca va fuera del código.

### 2.23.0 (code 46)
La 2.23.0 responde a los 16 puntos que Armando pidió el 15 dic 2026:
- **Gusto de las dos plataformas** (`taste.ts`, ajuste `taste:v2`): junta lo más oído en Spotify, YouTube Music y MURMUR, y los artistas cercanos. Todo lo que recomienda la app parte de ahí: cola, aleatorio, «Hecho para ti», novedades, estados de ánimo y en vivo.
- **Curador** (`curator.ts`): lo que suena después de una canción sale de cinco lugares (su radio, más del artista, artistas cercanos, otra radio y costumbres), puntuado por cercanía, gusto y novedad. Lo sugerido en 21 días espera. Aprende qué lugares aciertan según lo que se oye o se salta. Sustituye a la cola fija de antes.
- **Las dos plataformas** (`platforms.ts`, `spotifyBridge.ts`): lo automático reparte entre Spotify y YouTube, y lo que suena de YouTube se anota en el historial de YouTube Music (`YouTubeListening.kt`, a los 30 s, nunca en «Modo invitado» ni con canciones de invitados de la JAM). Spotify registra lo suyo solo.
- **«Hecho para ti»** (`discoverMixes.ts`): playlists con relojes distintos que empiezan cada vez por otros artistas. `isReissue` deja fuera de «Lo nuevo de tus artistas» recopilatorios, remasterizaciones y aniversarios. `RECIPE` en `autoMixes.ts` se sube cuando cambia la forma de hacerlas, para que se renueven al actualizar.
- **JAM por internet** (`JamRelay.kt`, `JamService.kt`, `docs/jam/`): el enlace es `https://armando-trejo.github.io/murmur/jam/#<secreto>`. Teléfono e invitado se encuentran en un servidor MQTT público (EMQX, con HiveMQ de respaldo) y todo va cifrado con AES-256-GCM; la llave solo viaja en el enlace. El servicio en primer plano la mantiene con el teléfono bloqueado. La vía por Wi-Fi (`/j/<token>/`) sigue como alternativa.
  - La página se edita en `public/jam/index.html`; `npm run build` la copia a `docs/jam/` (`scripts/jam-page.mjs`). **GitHub Pages la sirve desde `main`: un cambio en la página llega a los invitados al hacer push, sin publicar APK.**
  - El invitado ve carátula, letra y cola; pega enlaces de Spotify o YouTube; guarda canciones en su Spotify o YouTube Music (abre la canción en su app).
- **Bolsillo** (`PocketGuard.kt`): con la pantalla bloqueada y el sensor tapado, los botones de la pantalla de bloqueo no hacen nada. Se apaga en Opciones › Apariencia.
- **Spotify**: si la app de Spotify toma la reproducción, MURMUR reconecta su reproductor en vez de quedarse sin Spotify (`WebSdkEngine.kt`).
- **Teléfono bloqueado** (`WebAwake.kt`): con la app oculta, al cabo de un minuto Android congela la página web (ni `setTimeout`, ni promesas, ni `fetch`), y con ella la cola automática y las búsquedas de la JAM. `WebAwake` la despierta 25 s con cada aviso del reproductor y la mantiene despierta mientras haya JAM. Probado el 15 dic 2026 con la pantalla apagada 150 s: siguiente, pausa, búsqueda (1.9 s), enlaces de Spotify y YouTube, cola y letra. Para repetirlo, revisar que `mWakefulness` siga en `Dozing`.
- **Botones de audífonos** (`HybridMediaService.onMediaButtonEvent`): Media3 1.4.1 solo entrega `ACTION_DOWN`; esperar `ACTION_UP` los deja muertos.
- **Subidas de fans** (`sameUpload` en `blendMixes.ts`): «[festival] Thundercat--- Them Changes» y «Them Changes» cuentan como la misma canción en la cola automática.
- **Abrir o minimizar el reproductor ya no reinicia la canción:** el arrastre hacia abajo en diagonal se leía como «canción anterior». `coverSwipe` pide un gesto claramente horizontal.

### 2.22.1 (code 45)
La 2.22.1 trae:
- **«Volumen parejo»** (`Loudness.kt`, Opciones › Apariencia, encendido por defecto). Lleva cada canción de YouTube a −11 LUFS (`TARGET_DB = 3` sobre la referencia de −14 de YouTube). Baja hasta 12 dB con el volumen del reproductor y sube hasta 6 dB con LoudnessEnhancer, aplicado a los dos reproductores, a la mezcla y a la cadena sin pausas.
  - **De dónde sale el dato:** la respuesta del reproductor ya no trae `loudnessDb`, sino `trackAbsoluteLoudnessLkfs` y `loudnessTargetLkfs`. Se lee del `playerResponse` privado del extractor de NewPipe por reflexión; el cliente directo ANDROID_MUSIC hoy recibe LOGIN_REQUIRED.
  - **Canciones descargadas:** el dato se pide en segundo plano una vez.
  - **Sin dato:** se mide durante 25 s (falta calibrar `measureOffsetDb`).
  - Los valores se guardan en `shared_prefs/loudness.xml`.
- **«Ok MURMUR» ya no se apaga tras «para».** `WakeWordService.useful()` leía `primaryPlayer.isPlaying` desde su hilo, ExoPlayer lanzaba «wrong thread» y la escucha quedaba «en espera». Ahora usa `playingAnyThread`. El fallo venía de antes.
- La búsqueda de YouTube de la voz tiene un límite de 4 s.
- **Visualizador:** sin etiquetas, cifras, líneas de marco ni marcas; reloj con tipografía delgada del sistema en lugar del de puntos.
- **Para probar:** las teclas multimedia mandadas por ADB pueden llegarle a otra app; mejor `scripts/dev/voz.ps1 "siguiente"`.

### 2.22.0 (code 44)
La 2.22.0 trae:
- **Visualizador nuevo** (`AuraStageView.kt`). Cuatro fondos fluidos rotan con cada canción y cada 90 s, con fundido: líquido, malla, seda y aurora. Tres indicadores de ritmo rotan aparte: pulso (rayos con degradado), topolíneas (con ondas en cada golpe) y glow (líneas con brillo). Tiene marco brutalista con etiquetas mono. Ya no hay franja de puntos ni chispas, y los controles quedan más arriba. `showLook()` fija un estilo para las pruebas; `VisualizerRenderTest.everyLookRenders` deja una imagen por estilo en `android/app/build/visualizer-preview`.
- **Opciones › Apariencia › «Bloquear la barra en la pantalla musical»** (`VisualSeekLock`, apagada por defecto).
- **Inicio sin playlists editoriales genéricas de YouTube Music** (`withoutGeneric`: `RDCLAK…` o de autor «YouTube Music»). Se quedan las de la comunidad y los mixes personales.
- **Encabezado del reproductor en una línea** e icono de onda para el visualizador.
- **Mini reproductor en Buscar:** se oculta solo con el teclado abierto (`MainActivity` pone `data-keyboard`).
- **Invitación a la JAM** con texto, versión HTML y vista previa: la página trae Open Graph y `og.jpg`, generado con `scripts/build-jam-card.mjs`; el servidor sustituye `{{ORIGIN}}`.

### 2.21.1 (code 43)
La 2.21.1 trae:
- **Gestos en la página del invitado:** a la derecha añade (en resultados) o pone «que suene después» (en la cola, solo un DJ); a la izquierda quita una canción de la JAM, solo al soltar.
- **DJ por invitado:** el anfitrión toca a un invitado en el panel JAM. Un DJ puede pausar, saltar, poner canciones primero y mover la primera de la cola (`control`, `add` con `next`, `move` a 0). Los demás solo añaden y ordenan.
- **Controles en la página del invitado**, bloqueados si no es DJ.
- **`playList` conserva las canciones de invitados que no han sonado**, justo después de la nueva (voz, búsqueda, álbum).
- **Mezclar ahora y JAM** en una sola fila; el buscador del invitado ya no muestra dos «X».

### 2.21.0 (code 42)
La 2.21.0 trae:
- **JAM** (`JamPlugin.kt`, `src/core/jam.ts`, `public/jam/`). El teléfono sirve una página en la red local (`http://<ip>:8737/j/<token>/`), y los invitados en el mismo Wi-Fi o en el hotspot la abren con el QR para buscar, añadir, ordenar y quitar lo que añadió la JAM. Sus canciones llevan `jamGuest` y no entrenan el algoritmo salvo con ♥.
- **Compartir** (`src/core/share.ts`): enlace de YouTube Music o de Spotify, solo si es la misma canción.
- **Voz con YouTube primero** (`youtubeUnderstood`). Hay tres niveles. Si YouTube (entre sus primeros 3 videos) y YouTube Music coinciden, la canción suena directo con 0.93 («iwachu» → «Chop Suey!»). Una subida oficial suena con 0.86. Si el primer video comparte palabras con lo pedido, suena con 0.76–0.8 y las demás opciones quedan a un toque («intro 2 de naruto» → «Haruka Kanata»). `learnFromListening` aprende esas palabras cuando el dueño escucha 45 s o la mitad de la canción.
- **Cola automática** (`continuation.ts`): bloques de 15 canciones. Empieza por las que el dueño suele poner después, sigue con una muestra distinta de su radio personal, recuerda lo que ya sugirió durante 4 días y, con Aleatorio, una cola automática trae otras 15. **Causa de las «5 canciones que no van»:** con el presentador «cada 5» y los ambientes activados, la cola metía bloques de 5 de un ánimo genérico. Ahora los ambientes solo siguen cuando lo que suena ya viene de un ánimo.
- Todo se probó en el teléfono del dueño con la 2.21.0 instalada. El QR se leyó con ZXing desde una captura y la PC entró como invitado por Wi-Fi para añadir, mover y quitar canciones. jsQR no lee el QR con logo; ZXing, el lector de Android, sí.

### 2.20.0 (code 37)
La 2.20.0 hace que Spotify suene desde Spotify dentro de MURMUR (Web Playback SDK, sin la app de Spotify), guía para que cualquiera conecte su propia llave de Spotify, Android Auto, actualización desde la app, «Modo invitado» y un filtro para que pruebas o peticiones ajenas no entrenen el algoritmo. **Cambio de firma:** desde aquí todo va con la llave de release (`d03a64dd…`, solo en la bóveda de la PC Maindsoft). Detalle en [CONTINUAR-MURMUR.md](CONTINUAR-MURMUR.md).

### 2.19.0 (code 36)
La 2.19.0 trae la edición de la biblioteca (crear, renombrar, quitar y eliminar playlists, álbumes y canciones, sin que una sincronización lo deshaga), guardar un álbum sin llenar Guardadas, la carátula del álbum aplicada a sus canciones, instrucciones de voz de todos los días (volumen, repetir, quitar de favoritos) y una escucha que deja de confundir artistas.

**Ojo con la firma:** el 26 nov 2026 el teléfono se pasó a la llave de prueba de la PC RAM (`78d2b623...`). Hubo que desinstalar y reinstalar, y volver a iniciar sesión en YouTube Music y Spotify. Los respaldos de ese momento están en `../respaldo-telefono-2.18.0/`. Para que la PC Maindsoft vuelva a instalar encima, hay que llevarle `C:\Users\RAM\.android\debug.keystore` por USB.

### 2.18.0 (code 35)
La 2.18.0 trae el panel de voz con ondas y la elección de una voz más natural para el presentador y las respuestas.

### 2.17.1 (code 34)
La 2.17.1 agrega el indicador de voz en cada paso: escucha, búsqueda y preparación.

### 2.17.0 (code 33)
La 2.17.0 trae voz que busca primero en tu biblioteca por cómo suenan los nombres, buscador y ordenamientos en la biblioteca, mix del momento personal, modos de escucha de «Ok MURMUR» y botón de voz en el widget. Cada versión se publica también como release en GitHub con su APK (`gh` está en esta PC). Detalle en [CONTINUAR-MURMUR.md](CONTINUAR-MURMUR.md).

### 2.16.0 (code 32)
La 2.16.0 trae «Solo mi voz», respuestas habladas, presentador, temporizador por voz, widget, gestos nuevos, mix del momento y aviso de actualización. Detalle y lo que falta probar en [CONTINUAR-MURMUR.md](CONTINUAR-MURMUR.md). Lo de abajo describe la 2.15.0, que sigue vigente.

### 2.15.0 (code 31)
Hecha en la PC RAM e instalada en el teléfono del dueño por depuración inalámbrica (`adb connect <ip>:<puerto>`; el cable USB de esa PC falla). Trae:
- voz con doble comprobación de «Ok MURMUR» y comandos de control;
- nada de adivinar canciones;
- sliders con la duración real;
- respaldo automático en Descargas/MURMUR;
- gestos con animación.

El detalle está en [CONTINUAR-MURMUR.md](CONTINUAR-MURMUR.md). La 2.14.1 recuperó los arreglos de audio de la 2.7.1.

**Firma:** el teléfono tiene ahora versiones firmadas con la llave de prueba de la PC RAM (`78d2b623…`). Para que la PC original genere versiones que se instalen encima, copia `C:\Users\RAM\.android\debug.keystore` a `%USERPROFILE%\.android\debug.keystore` en esa PC por USB (respalda antes la suya). Sin la misma firma, cada cambio de PC obliga a desinstalar. La restauración desde `Descargas/MURMUR/murmur-respaldo.json` evita empezar de cero, pero hay que volver a iniciar sesión.

La 2.14.0 (code 29) fue la primera versión para compartir: firmada para distribución, sin depuración, con bienvenida, Conexiones simplificada y reporte de cierres. Funciones de las últimas entregas:
- **La música no se detiene:** `src/core/continuation.ts`. Con 2 o menos canciones restantes agrega 12 afines sin repetir ninguna versión. En Buscar, tocar un resultado reproduce solo esa canción.
- **Respaldo de versiones:** `anotherVersion()` en `spotifyBridge.ts`. Si una plataforma no tiene la canción o está bloqueada, usa la otra o la salta.
- **Spotify suena con el motor de MURMUR** (su gemela de YouTube Music): no depende de la app de Spotify ni de Premium. Los motores propios de Spotify están en Opciones avanzadas.
- **Voz conversacional:** `VoiceIntentParser.ts` (controles por palabras clave, muletillas, verbos coloquiales y plataforma en cualquier parte de la frase) más `requestResolver.ts` (lo que no tiene forma fija se resuelve contra los catálogos de Spotify y YouTube Music). Los ambientes salen de playlists de YouTube Music.
- **«Ok MURMUR»:** Vosk local, cancelación de eco con música por la bocina y umbral adaptable. El dueño lo probó y funciona.
- **Recuerda la sesión:** cola, canción y segundo en `murmur.session`; reanuda con `startAtMs`.
- **Hecho para ti:** Descubrimiento diario (10) y semanal (20) que aprenden de lo que escuchas, guardas y saltas. Además: aleatorio mágico, editor de carátulas, buscador dentro de playlists y álbumes, mezcla al ritmo y descargas inteligentes por Wi-Fi.

## Pendiente
1. **Probar la 2.14.0 en el teléfono:** bienvenida, Conexiones, reporte de cierres y la voz con frases reales. Solo se probó en la vista previa web y con pruebas automáticas.
2. **Spotify para otros usuarios:** la app no trae Client ID integrado. El dueño escribe el suyo en Conexiones › Spotify › Opciones avanzadas. Para integrarlo hay que poner `VITE_SPOTIFY_CLIENT_ID=...` en `.env.local` (no se sube al repositorio) y compilar de nuevo. Spotify en modo desarrollo solo admite 25 usuarios dados de alta en su panel.
3. **Cosas que faltan para usuarios sin conocimientos técnicos:** aviso de actualización (hoy se mandan a mano), y probar la bienvenida en teléfonos con pantalla baja.
4. **Ideas de IA propuestas, sin implementar:** modelo de textos multilingüe de unos 30 MB en lugar del Universal Sentence Encoder (que está en inglés); un modelo de lenguaje opcional (Gemma de unos 500 MB) para conversación y un DJ que presente las canciones; perfiles por horario.
5. **GitHub:** desde la PC original, la cuenta `ineditodigital-sudo` no tenía permiso de escritura. La PC RAM sí subió versiones antes (la 2.7.0 está en `main`).
6. **Probar la 2.14.1 en el teléfono:** que una canción tocada en frío empiece más rápido y que reordenar la cola al final de una canción no deje silencio.

## Compilar
- **Requisitos:** Node 20+, JDK 17+, Android SDK (en `android/local.properties`, `sdk.dir` con `C\:/...` escapado). La librería nativa de Spotify (`libmurmurspotify.so`) **no** viene en el repositorio: `.gitignore` excluye `android/app/src/main/jniLibs/`. Hay que copiarla de una compilación anterior a `android/app/src/main/jniLibs/<abi>/` y compilar con `-x compileSpotifyNative`, o compilarla con Rust (`scripts/build-spotify-native.mjs`). El código de `native/` no cambia desde la 2.5.1.
- **Firmas de prueba por PC:** cada PC firma las versiones de prueba con su propio `~/.android/debug.keystore`. Las de la PC RAM llevan `78d2b623…` y las de la PC original `b2c540f0…`. Una versión de una PC no se instala encima de la de otra. Para que ambas PC produzcan la misma firma, hay que copiar el mismo `debug.keystore` a las dos por un medio seguro (USB), nunca por el repositorio.
- **Web:** `npm.cmd ci`, después `npx.cmd tsc -b` y `npx.cmd vitest run` (214 pruebas).
- **APK de prueba:** `npm.cmd run android:sync` y, desde `android`:
  `.\gradlew.bat :app:testDebugUnitTest :app:lintDebug :app:assembleDebug "-Pkotlin.incremental=false" "-Pabi=arm64-v8a" -x compileSpotifyNative --console=plain`
  En PowerShell los `-P` van entre comillas. Después de sincronizar, deshacer los cambios de saltos de línea: `git checkout -- android/app/capacitor.build.gradle android/capacitor.settings.gradle`.
- **APK de prueba firmado como los de GitHub (desde 2.20):** `scripts/dev/compilar-prueba.ps1` compila con depuración, firma con la llave de release y lo instala encima por ADB. Cierra antes `npm run dev`: su vigilante traba `cap sync`.
- **APK para compartir:** `scripts/compilar-release.ps1`. Necesita la llave de la bóveda local de la PC original (`murmur-firma` y `murmur-release.jks` en `%LOCALAPPDATA%\Inedito-Boveda`). **Solo esa PC puede firmar las versiones para compartir.** Si la llave se lleva a otra PC, tiene que ir por un medio seguro, nunca por el repositorio.
- Las versiones de prueba y las de compartir tienen firmas distintas. Para cambiar de una a otra en el teléfono: Exportar respaldo, desinstalar, instalar e Importar respaldo.
- **Vista previa web:** `npm.cmd run dev`; abrir `http://localhost:5173/?bienvenida` para ver la bienvenida (con viewport de 390×844 y de 360×640).

## Probar en el teléfono (solo con la versión de prueba, que permite depuración)
- **ADB:** `%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe`. En Windows a veces hay que reautorizar la depuración USB.
- **Inspeccionar la app:** `adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>` y luego `node scripts/dev/cdp.mjs "<expresión JS>"`.
- **Comandos de voz sin hablar:** `scripts/dev/voz.ps1 "ponme bailarina de miranda en spotify"`. Manda el texto como si lo dijera el reconocedor y muestra qué entendió MURMUR (`voice:log`) y qué está sonando.
- **Ver la escucha de «Ok MURMUR»:** `adb shell setprop log.tag.MURMUR DEBUG` y luego `adb logcat -s MURMUR` (líneas «wake mic»).
- La versión para compartir no permite inspeccionarla por dentro: con ella solo sirven logcat, capturas y el reporte de cierres.

## Decisiones tomadas (no volver a discutir)
- Spotify suena con el Web Playback SDK dentro de MURMUR (desde 2.20; Widevine en el WebView sí funciona en el teléfono del dueño). librespot sigue rechazado por Spotify. La gemela de YouTube Music queda como respaldo y para cuentas sin Premium. **No depender nunca de la app de Spotify** (lo reiteró el dueño el 26 nov 2026): Connect queda solo como opción avanzada.
- Spotify ya no permite leer playlists ajenas en modo desarrollo. Los ambientes usan playlists de YouTube Music: `youtubePlaylists`, y hay que quitar el prefijo «VL» antes de llamar a `youtubeCollection`.
- La voz entiende sin comandos fijos: unas pocas reglas para los controles y, para la música, los catálogos deciden. Desde 2.15 la música solo suena con un pedido explícito («pon», «quiero», «en Spotify»): MURMUR no adivina.
- «Ok MURMUR» comprueba la frase dos veces y solo abre el micrófono con la app en pantalla, con música o hasta 10 min después de pausar.
- No se publica en Google Play, porque extraer audio de YouTube va contra sus reglas. Se distribuye el APK directo.
