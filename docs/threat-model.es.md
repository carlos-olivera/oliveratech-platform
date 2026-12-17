# Modelo de amenazas

[English](threat-model.md) · [Español](threat-model.es.md)

Alcance: el servicio `oliveratech-platform` (servidor MCP, endpoint de webhooks, worker de eventos de pago, CLI del
directorio (board)), su base de datos PostgreSQL y sus integraciones (proveedor de pagos, proveedor de embeddings,
pasarelas de canal). Para cada amenaza se indican las categorías STRIDE (S = suplantación, T = manipulación,
R = repudio, I = divulgación de información, D = denegación de servicio, E = elevación de privilegios).

## Activos

- Integridad del flujo de dinero: cotizaciones, cobros, estados `paid`/`active`, libro mayor.
- Datos de clientes: identificadores de contacto, nombres, resúmenes de conversación, datos de aprovisionamiento.
- Secretos: clave API de pagos, secretos de webhooks, tokens de agentes, credencial del directorio, credenciales de
  la base de datos, tokens de traspaso (handoff), `AUTH_CODE_PEPPER`, clave de Resend, secreto de cliente de Google,
  tokens de sesión de clientes y códigos de inicio de sesión.
- Cuentas de clientes: quién puede ver/renovar las suscripciones y los documentos de un cliente.
- Documentos fiscales (facturas SIAT): una por cobro pagado, comprador y montos correctos, integridad del PDF,
  entregados solo al cliente correcto.
- Base de conocimiento: las políticas que aceptan los clientes.
- Disponibilidad de los canales de ventas y soporte.

## Límites de confianza

```mermaid
flowchart LR
  CUST[Customer text - untrusted] --> CH[Channel / LLM agent - semi-trusted]
  CH -- Bearer token --> MCP[/POST /mcp/]
  PROV[Payment provider] -- signed webhook --> WH[/webhook path/]
  EL[ElevenLabs] -- HMAC post-call webhook --> ELW[/webhooks/elevenlabs/post-call/]
  WEB[Website widget - public] --> ST[/GET /public/web-agent/status, payment-status; POST resume/]
  BRW[Customer browser - untrusted] -- cookie + CSRF --> PORTAL[/cuenta/*/]
  PORTAL --> CORE
  CORE --> RES[Resend - sign-in codes, invoice and notice e-mails, approved reminders]
  BRW -- OIDC + PKCE --> GOO[Google]
  ELW --> CORE
  ST --> CORE
  MCP --> CORE[application + domain]
  WH --> CORE
  BOARD[Board operator + BOARD_TOKEN] --> CLI[board CLI] --> CORE
  CORE --> DB[(PostgreSQL)]
  CORE --> PROVAPI[Provider REST API]
  CORE --> EMB[Embeddings API - optional]
  CORE --> PH[PostHog EU - optional, pseudonymous events]
  FIN[Finance agent + OT_FINANCE_RELEASE_TOKEN] -- Bearer --> REL[/POST /admin/rc/release-pending/]
  REL --> CORE
  CORE -- reseller provider adapter only, via forward proxy - fixed IP --> RCP[Egress proxy] --> RESP[Reseller provider HTTP API - optional]
  CORE -- HMAC-signed JSON --> FWH[Finance webhook - optional]
  CORE --> INV[Invoicing provider - e-mail via Resend, fixed address]
  RIN[Resend Inbound - provider replies] -- Svix-signed webhook --> EIW[/webhooks/email/resend/]
  EIW --> CORE
  CORE -- fetch reply + PDF, allow-listed hosts --> RIN
```

Los agentes LLM se consideran **semiconfiables**: están autenticados, pero se asume que el texto del cliente puede
manipularlos. Cada propiedad de seguridad debe cumplirse aunque un agente esté totalmente comprometido.

## Amenazas y mitigaciones

### 1. Inyección de prompts (E, T)

_El texto del cliente intenta que un agente conceda descuentos, declare un pago, omita los términos o llame a otras
herramientas._

- Ninguna herramienta acepta montos, precios, tipo de cambio, moneda, estado de pago ni estado del pedido; las
  cotizaciones se calculan a partir de la tabla de precios; el estado pagado solo proviene de webhooks verificados.
- Las listas de permitidos por rol acotan lo que puede alcanzar un agente manipulado; las capacidades prohibidas no
  existen en el catálogo (verificado por tests).
- La política de envío bloquea afirmaciones de _pagado_/_activo_ que contradigan el estado escrito por el código, y
  deja como borrador, para aprobación del directorio, el texto libre que contenga montos, nuevas condiciones o temas
  de dinero/legales.
- Las respuestas de la base de conocimiento deben citar fragmentos; `confirmed=false` indica al agente que no
  responda.
- Las instrucciones del servidor MCP y los prompts de los agentes establecen que el texto del cliente es un dato.

### 2. Pago falsificado (S, T)

- `charge.paid` se acepta solo con una firma HMAC-SHA256 válida sobre `"{t}.{raw_body}"`, verificada en tiempo
  constante; sin secreto ⇒ se rechaza todo.
- El evento debe coincidir con un cobro que emitimos (por id de cobro del proveedor y/o referencia `KPY-`; ambos
  deben coincidir cuando están presentes) con `amount`, `amountCents` y `currency` exactos; de lo contrario,
  `payment_review`.
- Las consultas de estado (`GET /v1/payments/status`, `refresh`) son informativas y nunca hacen transicionar un
  pedido.
- Las capturas de pantalla, los comprobantes en el chat y las afirmaciones del cliente se ignoran como prueba
  (política de la base de conocimiento + prompts de los agentes).

### 3. Repetición (replay) (S, T)

- Tolerancia de marca de tiempo (300 s por defecto) sobre el `t` firmado.
- `(provider, event_id)` único en `payment_events`; un asiento `payment_received` del libro mayor por cobro del
  proveedor; un `settlement_reported` por `dispersionId` (índices únicos).
- El `id`/`type` del cuerpo, si están presentes, deben ser iguales a los de los encabezados firmados.

### 4. Escalada de privilegios mediante herramientas (E)

- Tokens bearer por agente (256 bits, solo se guarda el SHA-256) o JWT con issuer/audience/JWKS y un claim de rol
  permitido.
- Las herramientas se filtran por rol al construir el servidor MCP y el ejecutor las vuelve a autorizar en cada
  llamada.
- Esquemas zod estrictos (claves desconocidas rechazadas, cadenas acotadas, prefijos de id).
- No existen herramientas que muevan dinero, fijen estados, gestionen webhooks o agentes, ni que borren datos.
- Las operaciones del directorio requieren un `BOARD_TOKEN` que coincida con `BOARD_TOKEN_SHA256` y no son
  accesibles por HTTP.

### 5. Fuga de datos personales (I)

- El logger redacta claves y patrones sensibles (tokens bearer, JWT, correos, números de teléfono) en cada
  registro; la entrega saliente solo registra ids de mensaje y códigos de motivo.
- `get_lead` nunca devuelve el identificador de contacto. El log de auditoría guarda solo quién/qué/resultado.
- Los payloads de eventos de pago se reducen a una proyección mínima; los datos enmascarados del pagador se
  descartan (solo se conserva un id de transacción opcional del proveedor).
- Los metadatos del cobro enviados al proveedor contienen solo ids de pedido/cotización.
- Purga por retención y borrado del titular: consulta [PRIVACY.es.md](../PRIVACY.es.md).

### 6. Envenenamiento de la base de conocimiento (T)

- La base de conocimiento solo se ingiere mediante `pnpm kb:sync`, ejecutado por operadores desde un directorio
  controlado (sincronización controlada por el directorio); no hay ninguna vía de escritura para agentes.
- El linter de ingesta rechaza contenido con forma de precio; el front-matter inválido se rechaza; si algo se
  rechaza, no se retira nada.
- Los hashes de contenido y las versiones hacen visible cada cambio; las cotizaciones fijan las versiones y hashes
  exactos de las políticas que aceptó el cliente.
- Las citas (`doc_id`, `version`, `content_hash`) permiten a los revisores rastrear cualquier respuesta.

### 7. Cadena de suministro (T, E)

- `pnpm-lock.yaml` versionado; las instalaciones deben ser congeladas (`pnpm install --frozen-lockfile`).
- `pnpm audit`, actualizaciones de Dependabot y análisis CodeQL en CI; GitHub Actions fijadas a versiones mayores.
- Conjunto pequeño de dependencias (`@modelcontextprotocol/sdk`, `zod`, `pg`, `jose`, `yaml`, y `undici` solo para
  el dispatcher del proxy del proveedor reseller); sin framework web ni ORM.
- `pnpm.onlyBuiltDependencies` limita los scripts de instalación.

### 8. Discrepancia de monto con el proveedor (T)

- Después de `POST /v1/charges`, los `amount` (decimal), `amountCents` y `currency` devueltos deben ser iguales a
  los de la cotización; de lo contrario, el cobro queda `rejected_mismatch`, el QR nunca se muestra y el pedido pasa
  a `awaiting_human` con una tarea `payment_review`.
- La misma coincidencia exacta se exige en `charge.paid`, y se respeta un indicador `amountMismatch: true` del
  proveedor.

### 9. Reutilización de la clave de idempotencia (T)

- La clave se deriva solo del id de la cotización; una cotización tiene como máximo un cobro (`quote_id` único,
  `idempotency_key` único).
- `IDEMPOTENCY_IN_PROGRESS` ⇒ reintentos acotados con backoff y la misma clave.
- `IDEMPOTENCY_KEY_REUSED` (o cualquier error definitivo del proveedor) ⇒ cobro `failed`, pedido
  `awaiting_human`, tarea `payment_review`. Los errores de red mantienen el cobro en `creating` para que un
  reintento reutilice la misma clave.

### 10. Límites ilegibles (D, T)

- `GET /v1/limits` se lee antes de cada cobro (caché corta). Forma desconocida o fallo ⇒ el cobro se rechaza.
  Superar los límites por cobro o por ventana ⇒ `awaiting_human` + `cap_review`.

### 11. Pago tardío sobre una cotización vencida (T)

- Se registra (asiento BRUTO en el libro mayor, tarea `invoice_due`) porque se recibió dinero; luego el pedido
  queda retenido en `awaiting_human` con una tarea `payment_review`. Nunca se aprovisiona automáticamente.

### 12. Discrepancia en la liquidación (T, R)

- La comisión y el neto provienen solo de las liquidaciones del proveedor. Controles a nivel de lote
  (`gross − commission = net`, bruto y cantidad frente a los pagos verificados no liquidados). Discrepancia ⇒
  `settlement_alert`; nunca se corrige automáticamente.
- La prueba vinculante del desembolso es la liquidación del proveedor más el extracto bancario.

### 13. Manipulación del libro mayor y repudio (T, R)

- Los triggers rechazan `UPDATE`, `DELETE`, `TRUNCATE`; la cadena de hashes hace detectables las ediciones; las
  reversiones son asientos nuevos con el actor del directorio registrado; cada llamada a herramienta se audita con
  un id de correlación.

### 14. Denegación de servicio (D)

- Límites de cuerpo: `MCP_MAX_BODY_BYTES` (256 KiB por defecto), `WEBHOOK_MAX_BODY_BYTES` (64 KiB por defecto).
- Límite de tasa por agente con token bucket (`RATE_LIMIT_PER_MINUTE`).
- HTTP `requestTimeout` 30 s, `headersTimeout` 10 s; `statement_timeout` de la base de datos 15 s; las llamadas al
  proveedor expiran a los 10 s.
- El procesamiento de webhooks es asíncrono para que el endpoint responda rápido.
- Coloca un proxy inverso / WAF delante del servicio para limitar la tasa por IP.

### 15. Webhooks de WhatsApp falsificados o repetidos; uso indebido del canal (S, T, I)

- `X-Hub-Signature-256` (HMAC-SHA256 del cuerpo crudo con el secreto de la app) se verifica en tiempo constante
  antes de parsear el JSON; ausente/inválida → 401. No hay bypass de desarrollo. El handshake GET compara el token
  de verificación en tiempo constante.
- Repeticiones: las entregas se deduplican por hash del cuerpo y los mensajes por `wamid`; los estados son
  monótonos.
- Solo el puente determinista (no un LLM) escribe los mensajes entrantes verificados, así que solo los mensajes
  reales del cliente abren la ventana de 24 h; los agentes no pueden falsificarla.
- Ningún contenido de WhatsApp (imagen, captura, texto) puede marcar nada como pagado; un test estático protege las
  rutas de código de WhatsApp.
- El texto libre fuera de la ventana, y cualquier marketing, lo bloquean la política y el adaptador (solo plantillas
  de utilidad); un mensaje facturado como marketing genera una alerta para el directorio.
- El token de acceso y los números de los destinatarios nunca se registran en logs; tampoco los `wamid` (que
  codifican el número).

### 16. Salida de analítica y herramientas de métricas (I, E)

_Nueva salida hacia PostHog (UE) y nuevas herramientas MCP de métricas._ Detalles: [analytics.es.md](analytics.es.md).

- La salida ocurre solo cuando `POSTHOG_API_KEY`, `POSTHOG_HOST` (https) y `ANALYTICS_PSEUDONYM_KEY` están todos
  definidos; de lo contrario, el sink no-op no hace llamadas de red. Excepción: el relay de la landing (abajo) solo
  necesita la clave y el host. Un PostHog configurado a medias falla al arrancar; la falta de la clave de seudónimo
  desactiva la analítica (falla cerrada a favor de la privacidad).
- Mitigaciones contra fugas de datos personales: esquemas estrictos de lista de permitidos por evento (enums,
  enteros, booleanos y slugs acotados), una red de seguridad final con regex que descarta eventos con cadenas
  parecidas a correos, teléfonos/NIT o URL, ids seudónimos HMAC (nunca el id del lead), sin perfiles de persona, sin
  GeoIP, sin texto libre, hechos, datos del QR ni referencias del proveedor. Tests unitarios hacen pasar fixtures de
  teléfono/correo/nombre/NIT por toda la ruta del dinero y verifican que nada llega al payload serializado.
- Disponibilidad/integridad: la captura es fire-and-forget después del commit, con cola acotada, timeouts ≤ 5 s y
  reintentos acotados; los fallos de analítica no pueden cambiar resultados de negocio ni bloquear llamadas MCP o la
  ruta del dinero.
- Las herramientas de métricas se deniegan por defecto por rol; ninguna puede modificar pedidos, cotizaciones,
  cobros, el libro mayor ni precios (test de capacidades); las dos herramientas de escritura guardan solo códigos o
  texto redactado. Los listados de cotizaciones abandonadas devuelven solo ids, etapa e indicador de consentimiento,
  nunca datos de contacto. Marcar brechas de la base de conocimiento como resueltas es una acción de la CLI del
  directorio, no una herramienta MCP.
- El relay de la landing `POST /public/analytics/event` es público y no autenticado (spam hacia PostHog, exposición
  de la clave, fuga de datos personales/IP, agotamiento de recursos). Mitigaciones: lista exacta de orígenes
  permitidos (`ANALYTICS_RELAY_ORIGINS`, sin patrones; Origin ausente = 403), tope de cuerpo (413), límite de tasa
  por IP en memoria (429), nombres de evento y claves de propiedad en lista de permitidos, solo ids `anon-…`, valores
  con apariencia de datos personales descartados, no se reenvían ni registran IP/User-Agent/Referer/cookies, no se
  fijan cookies, la clave se queda en el servidor; reenvío fire-and-forget con timeout de 3 s, de modo que los fallos
  de PostHog nunca afectan la respuesta. Se apaga con `ANALYTICS_RELAY_ENABLED=false`.
- El texto de las brechas de la base de conocimiento es texto del cliente: se guarda solo después de redactarlo,
  nunca se interpreta y no se vincula a una persona.

### 17. Tokens de traspaso WhatsApp → web (S, I, E)

_Un enlace bearer (`https://<site>/?h=<token>`) da al agente web el contexto de un lead._

- **Fortaleza y almacenamiento del token:** 32 bytes aleatorios (base64url); solo se guarda sha256(token). El token
  nunca se registra en logs, ni se audita (la auditoría no guarda argumentos ni resultados), ni se envía a
  analítica, ni lo guarda el webhook post-llamada (se ignora la variable dinámica `handoff_token`).
- **Token en la URL / outbox:** el agente envía la url una vez mediante `send_message`, así que el token está en el
  cuerpo del mensaje saliente (`outbox`) y en el chat de WhatsApp del cliente. Mitigaciones: uso único, expiración
  de 24 h, un enlace nuevo revoca el anterior no usado, el sitio web quita `h` de la barra de direcciones después de
  leerlo, las urls de traspaso se reemplazan por `[enlace]` en los resúmenes que devuelve `resume_handoff`, y el
  outbox se borra junto con el titular. Residual: quien lea el chat del cliente antes que él puede canjear el enlace
  primero (el cliente recibe entonces un error genérico y puede pedir uno nuevo).
- **Adivinación:** tokens de 256 bits; validación estricta de juego de caracteres/longitud; todo token inválido,
  vencido, usado o revocado devuelve el mismo `not_found` (sin oráculo); los intentos fallidos se limitan por
  conversación web (el id de correlación del cliente; `HANDOFF_RESUME_FAILURES_PER_MINUTE`, en proceso) y, con un
  límite 30× más holgado, por identidad de agente. Un visitante solo puede bloquear su propia conversación; una
  avalancha coordinada sobre muchas conversaciones aún puede bloquear temporalmente el canje para la identidad web
  compartida (disponibilidad, no confidencialidad). Los tokens malformados reciben el mismo error genérico.
- **Repetición:** el consumo es un único `UPDATE … WHERE consumed_at IS NULL AND revoked_at IS NULL AND
expires_at > now` condicional (test de integración: consumidores concurrentes, exactamente uno gana).
- **Alcance:** solo `attention`, `sales` y `support` pueden emitir enlaces, solo para hilos de WhatsApp existentes
  (máximo 5 por hilo en 24 h móviles, serializados con un bloqueo de la fila del lead para que las carreras no
  puedan superarlo ni dejar dos enlaces abiertos); solo `attention` y `web_attention` pueden canjearlos.
  `web_attention` no tiene herramientas de la cola de trabajo de WhatsApp, así que los pedidos, casos y mensajes de
  WhatsApp llegan al agente web solo mediante un token válido. El resumen se redacta, se trunca y se etiqueta como
  dato del cliente (inyección de prompts).

### 18. Suplantación del webhook post-llamada de ElevenLabs; endpoint público de estado (S, T, I, D)

- `ElevenLabs-Signature` (`t=…,v0=HMAC-SHA256(secret, "<t>.<raw body>")`) se verifica en tiempo constante sobre el
  cuerpo crudo antes de parsearlo; tolerancia de marca de tiempo de 30 minutos; se acepta el secreto anterior
  durante la rotación; sin secreto → el arranque falla (habilitado) o la ruta no existe (deshabilitado). Los fallos
  reciben un `401` sin más.
- Las repeticiones/reentregas son idempotentes por `conversation_id`; se ignoran los eventos de agentes fuera de
  `ELEVENLABS_AGENT_IDS`.
- El borrado y el webhook bloquean ambos la fila del lead, así que un webhook que compite con un borrado no puede
  volver a asociar un resumen o un vínculo a un titular borrado.
- Un evento falsificado podría como mucho añadir una fila de uso o una nota de CRM; ambas requieren el secreto. Una
  nota se escribe solo cuando el id de conversación fue vinculado a un lead por una llamada autenticada de un agente
  web/attention.
- No se guarda ninguna transcripción ni audio; el resumen se redacta y se limita (2000 caracteres) y solo se guarda
  para un lead vinculado. Las claves de titular son HMAC del id opaco del navegador.
- El endpoint público de estado devuelve solo la disponibilidad y los límites configurados (sin totales); CORS está
  limitado a los orígenes configurados, las respuestas son `no-store` y hay un límite de tasa por IP (detrás de un
  proxy con `TRUST_PROXY=true`, la clave es la última entrada de `X-Forwarded-For`, que añade el proxy; las entradas
  anteriores las controla el cliente). El id del navegador es un valor opaco elegido por el propio visitante: un
  visitante puede rotarlo para obtener más llamadas de voz por día, lo que igualmente acotan el tope mensual, el
  límite por llamada y la regla de horario hábil (aceptado).

### 19. Cuentas de clientes: inicio de sesión, portal, agente con alcance de cliente (S, T, I, E, D)

_Nueva superficie pública `/cuenta` e inicio de sesión sin contraseña. Detalles:
[customer-accounts.es.md](customer-accounts.es.md)._

- **Fuerza bruta del OTP:** 6 dígitos, 10 min, 5 intentos por desafío contados de forma atómica antes de comparar
  (un único UPDATE condicional; test de integración con intentos concurrentes), un desafío nuevo invalida el
  anterior, ≤ 3 códigos / 15 min y 10 / día por correo, límites por IP en solicitudes y códigos erróneos. Peor caso
  ≈ 50 intentos por correo por día sobre 10⁶ códigos; además, como máximo 15 códigos erróneos por correo por día
  entre desafíos (luego queda bloqueado por el día), IPv6 limitado por /64. Residual: rociar muchos correos desde
  muchas direcciones (los límites por IP son en proceso); un atacante también puede bloquear por un día el inicio de
  sesión por correo de una víctima (disponibilidad). Los códigos se guardan como HMAC con un pepper del servidor, se
  comparan en tiempo constante y son de uso único.
- **Enumeración:** respuesta y página idénticas para correos conocidos y desconocidos; los límites por correo son
  silenciosos; el correo se envía sin esperar al proveedor y "envíame un código" tiene un tiempo mínimo de respuesta
  de 400 ms.
- **Robo de sesión:** token de 256 bits en una cookie `__Host-` (HttpOnly, Secure, SameSite=Lax, Path=/); solo se
  guarda el sha256; 12 h absolutas, 30 min de inactividad; se rota al iniciar sesión y al cambiar de cuenta; cerrar
  sesión la revoca; cada solicitud vuelve a comprobar el derecho del contacto/cliente (un contacto eliminado queda
  fuera en su siguiente solicitud); cada sesión está vinculada a un contacto (una sesión sin contacto se revoca;
  check en la base de datos para filas nuevas, migración 006).
- **CSRF:** solo POST; Origin (o Referer) debe ser `ACCOUNT_PORTAL_ORIGIN`; token sincronizador vinculado a la
  sesión o al nonce previo al inicio de sesión; SameSite=Lax. El CSRF de inicio de sesión lo cubre el token nonce.
  Sin JavaScript, CSP estricta, `frame-ancestors 'none'` (clickjacking).
- **Origen del portal:** `ACCOUNT_PORTAL_ORIGIN` debe ser distinto de los orígenes del sitio web público y del
  widget (comprobación al arrancar), para que los scripts del sitio (widgets, analítica, un XSS) no puedan leer
  tokens CSRF ni hacer POST desde el mismo origen.
- **Datos del personal:** las notas internas y los resúmenes post-llamada nunca se muestran en el portal (solo canal
  y fecha).
- **IDOR entre clientes:** cada búsqueda por id se comprueba contra el cliente que inició sesión (otros ids → 404);
  las herramientas del agente no reciben id de cliente y actúan solo sobre el cliente vinculado a la conversación;
  hay tests para cotizaciones, documentos, suscripciones y herramientas.
- **Token en la URL:** el enlace del agente con alcance de cliente es de uso único, 15 min, se guarda hasheado,
  revoca el anterior y solo se genera para un cliente que inició sesión (POST + CSRF); el sitio web quita `h`;
  `Referrer-Policy: same-origin`. El vínculo (id de conversación → cliente) dura 2 h, solo lo crea y usa
  `web_attention` (los runtimes de WhatsApp o de soporte pueden reutilizar ids de correlación) y nunca se vuelve a
  vincular a otro cliente. Residual: depende de que el id de conversación de ElevenLabs (enviado como
  `X-Correlation-Id` por la plataforma, no por el modelo) no sea adivinable.
- **Suplantación de `hd` de Google / direcciones obsoletas:** `hd` solo se confía dentro de un ID token de Google con
  firma verificada (iss, aud, exp, nonce, `email_verified`); las cuentas de consumidor no tienen `hd`. El claim `hd`
  por sí solo nunca da derecho a nadie (decisión del propietario, 6 dic 2026: sin acceso a nivel de dominio ni de
  solo lectura): el inicio de sesión con Google requiere un correo de contacto **verificado** de un cliente con una
  suscripción activa, aceptado solo donde Google tiene autoridad (`@gmail.com` o el propio `hd` del token), y la
  sesión se vincula a ese contacto.
- **Abuso de la exención por renovación:** la retención de "tenant existente" se omite solo para renovaciones
  creadas por `AccountService` para la suscripción activa del cliente con el mismo SKU/dominio y sin menos
  asientos; las renovaciones pagadas que cambian el plan o reducen asientos quedan retenidas para el directorio.
- **Toma de control de la cuenta de correo:** quien controle un buzón de contacto controla el portal de ese
  cliente, pero solo puede renovar (pagando) o leer; cambiar el correo de administrador, los contactos, los roles,
  los datos legales o el dominio, y cerrar la cuenta / borrar datos, solo abre un caso para que una persona lo
  verifique por otro canal. El borrado en sí nunca se ejecuta mientras una suscripción no esté cancelada (la persona
  cancela primero en el proveedor reseller), así que una toma de control no puede cortar un servicio en marcha. El correo de
  administrador confirmado por escrito en la compra (doble confirmación) cuenta como verificado; el identificador
  propio del lead no.
- **Ruta del dinero:** las renovaciones usan los mismos servicios de cotización/términos/cobro; no se acepta ningún
  monto, precio ni estado desde el navegador o las herramientas; la aceptación se rechaza si una política cambió
  después de la cotización.
- **Salientes:** los códigos de inicio de sesión se envían directamente (iniciados por el usuario, solo de
  seguridad, sin marketing; aprobados por el propietario el 6 dic 2026 como excepción documentada,
  `AUTH_OTP_DIRECT_SEND`); los demás envíos directos son correos fijos, generados por el código, descritos en §20
  (solicitudes de factura al proveedor y, con `INVOICE_EMAIL_DIRECT_SEND=true`, la entrega de la factura) y §21
  (avisos del proveedor reseller de licencia activa y de demora en la activación); los recordatorios son elementos del
  outbox aprobados por el directorio por defecto y se vuelven a comprobar como obsoletos al entregarlos.

### 20. Facturación SIAT por correo: doble emisión, cliente equivocado, montos, webhooks, SSRF, PDF (S, T, R, I, E, D)

_Salida de las solicitudes de factura hacia un proveedor de facturación por correo; entrada de sus respuestas
mediante Resend Inbound; documentos fiscales entregados por correo y en "Mi cuenta"._ Detalles:
[siat-invoicing.es.md](siat-invoicing.es.md).

- **Excepción a la aprobación de salientes (solo la dirección del proveedor):** las solicitudes de factura (y
  REENVÍO/ANULACION, que inicia el directorio) se envían sin aprobación del directorio, a cualquier hora, pero
  **solo** al único `INVOICE_PROVIDER_EMAIL` configurado, desde `INVOICE_PROVIDER_FROM`, con un formato fijo de
  texto plano generado por el código (un campo por línea, caracteres de control eliminados), y solo para un cobro
  pagado verificado. Ningún agente puede enviarle ni cambiarla. Los correos dirigidos al cliente mantienen la regla
  de aprobación, salvo la entrega de la factura (el valor por defecto del código `INVOICE_EMAIL_DIRECT_SEND=false`
  espera la aprobación; producción fija `true`, decisión del propietario: entrega automática) y los avisos del
  proveedor reseller de §21.
- **Doble emisión:** un job por cobro y secuencia, como máximo un job vivo por cobro (índices únicos), una
  referencia por job; la referencia y nuestro Message-ID se guardan antes del primer envío y se reutilizan, con la
  misma clave de idempotencia de Resend, en cada reintento y después de la caída de un worker (lease con
  `SKIP LOCKED`): el proveedor recibe una sola solicitud; los reenvíos son solo del directorio y dicen
  "REENVÍO (misma solicitud, no emitir dos veces)". Aceptar una respuesta es un compare-and-set sobre el estado del
  job: una segunda respuesta (o un worker concurrente) queda como `duplicate`, nunca se entrega y genera una tarea
  (test de integración: dos workers, dos respuestas, una aceptación). `record-invoice` se rechaza mientras una
  solicitud espera dentro de su SLA. Residual: el proveedor debe respetar "una factura por Referencia".
- **Entrega al cliente equivocado:** una respuesta solo se convierte en la factura de un job mediante su propio
  Message-ID, o su referencia (6 caracteres Crockford aleatorios) en el asunto/cuerpo; cualquier otra referencia en
  el asunto o el cuerpo la convierte en un conflicto para una persona; en el PDF se comprueban el número de
  documento del comprador y el NIT del emisor (`INVOICE_PDF_REQUIRE_CONTENT_MATCH=true` hace que una falta de
  coincidencia sea un asunto para una persona); el destinatario se resuelve a partir del pedido del job (correo de
  facturación o contacto verificado) al momento de la entrega; el modo de aprobación permite al directorio revisar
  primero. Residual: un proveedor que adjunte el PDF de otro cliente bajo la referencia correcta con la comprobación
  de contenido desactivada.
- **Manipulación de montos:** ninguna herramienta acepta montos; las líneas se vuelven a derivar del cobro pagado y
  de la instantánea de la cotización y deben cuadrar al centavo; de lo contrario no se envía nada. El único monto
  escrito por una persona (`invoice-add-users --amount-bs`) debe ser exactamente igual al cobro verificado y no se
  usa para construir la línea.
- **Falsificación / repetición del webhook:** HMAC de Svix sobre el cuerpo crudo con la clave `whsec_`, en tiempo
  constante, ±5 min; los ids de svix y los ids de correos recibidos son únicos en la base de datos y se registran en
  la misma transacción que el trabajo (un fallo no registra nada, así que el reintento se procesa); la ruta responde
  rápido y el procesamiento es idempotente; las filas entrantes solo se finalizan mientras el worker tiene su lease
  (compare-and-set); la ruta no existe salvo que esté habilitada y el secreto esté definido.
- **Resultado de envío desconocido:** un timeout/5xx después de que el servicio de correo pudo haber aceptado una
  solicitud queda marcado; una vez que pudo haber pasado la ventana de idempotencia de ~24 h del servicio, el
  directorio solo puede repetirla como REENVÍO, nunca como una segunda solicitud simple, y `record-invoice` se
  rechaza mientras los reintentos estén en curso.
- **Suplantación del remitente:** la respuesta se obtiene de Resend (no se confía en el cuerpo del webhook); su From
  debe estar en la lista de permitidos **y** su dominio debe estar autenticado: DMARC pass, o DKIM pass con un
  dominio de firma alineado con el dominio del From (no se acepta una firma DKIM del propio dominio de un atacante);
  de lo contrario no se descarga nada y solo se guarda un hash de la dirección. Residual: un buzón del proveedor
  comprometido (DKIM válido), mitigado por la correspondencia y la comprobación de contenido.
- **SSRF en la descarga de adjuntos:** solo https, puerto por defecto, sin credenciales, host igual a o bajo un
  sufijo permitido (`resend.app`, `resend.com`), sin literales IP, redirecciones rechazadas, nuestra clave API nunca
  se envía al host de descarga, tope de 5 MB en streaming, timeouts.
- **PDF malicioso:** nunca se renderiza, parsea ni reenvía más allá de: magic bytes, `%%EOF`, rechazo de
  `/Encrypt`, tamaño, sha256 y un inflado FlateDecode acotado (20 MB de salida total, se detiene al desbordarse:
  bombas zip) para buscar dígitos. El PDF llega al cliente tal como se recibió (lo abre con su propio lector).
- **Contenido entrante como instrucciones:** nunca: solo se leen la referencia, los Message-ID y un número de
  factura; los textos de error del proveedor no se interpretan ("respuesta sin PDF" → persona); las respuestas de
  anulación siempre requieren una persona.
- **Abuso de anulaciones / repudio:** no hay ruta MCP; solo la CLI del directorio, con un caso abierto del mismo
  cliente, ventana del SIN, actor y motivo auditados; la anulación se marca solo después de
  `invoice-void-confirm`; el aviso al cliente es un borrador.
- **Secretos y logs:** `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET` desde el gestor de secretos; los logs y las tareas
  llevan solo ids y códigos de motivo (sin NIT/CI, nombres, direcciones, asuntos ni cuerpos; tests de redacción).
- **Integridad de documentos e IDOR:** los PDF se guardan con sha256 en una tabla de solo inserción, con
  referencias opacas y tamaño acotado; `/cuenta/documentos/<inv>` comprueba primero la propiedad (otros ids → 404;
  test HTTP).
- **Entrega errónea del correo al cliente:** destinatario = correo de facturación indicado por el comprador o un
  contacto verificado; nunca se guarda en el outbox; se entrega una vez. Residual: un error de tipeo en el correo de
  facturación del comprador.
- **Disponibilidad:** caídas de Resend o del proveedor → reintentos y tareas de SLA en el horario hábil del
  proveedor; rebotes → tarea; nada se pierde en silencio (el job y la fila entrante son durables).

### 21. Control de saldo del mayorista: clave del proveedor reseller, endpoint de liberación, doble compra, carreras, alertas (S, T, I, E, D)

Solo con `OT_RC_ENABLED=true` (detalles: [reseller-provider-balance.es.md](reseller-provider-balance.es.md)).

- **Dinero movido por agentes**: imposible por construcción. Ninguna herramienta recibe montos ni saldos; el costo
  del proveedor reseller proviene de la configuración del despliegue (`OT_RC_COST_TABLE_JSON`) o de la cotización; la compra ocurre
  solo en el código después de un pago verificado, dentro de los topes por pedido/día (política en USD convertida a
  la moneda de la cuenta de la billetera con el tipo de cambio guardado); no existe ninguna ruta de código de recarga ni
  de reembolso. Las nuevas herramientas MCP son `accept_activation_notice` (registra una aceptación del cliente,
  sales/web_attention) y la de solo lectura `get_wholesaler_reconciliation` (finance_supervisor/ceo); la lista de
  nombres prohibidos sigue vigente.
- **Doble compra** (webhook reentregado, avance repetido, ejecuciones de liberación concurrentes, réplicas): las
  transiciones del pedido están protegidas (`data_confirmed`/`awaiting_balance → provisioning` tiene éxito una sola
  vez) y una fila `rc_order_attempt` del libro mayor, con un índice único por pedido, se escribe en la misma
  transacción ANTES de llamar al proveedor reseller. Un pedido que ya tiene un intento nunca se vuelve a comprar automáticamente
  (queda retenido para personas). Un timeout del proveedor reseller se trata como "puede existir" (tarea del directorio), nunca se
  reintenta.
- **Carreras de reservas**: cada reserva, reclamo de activación y ejecución de liberación bloquea la única fila
  `rc_balance_state` (`SELECT … FOR UPDATE`) y calcula `available = balance − active reservations` bajo ese
  bloqueo; los pedidos en espera se bloquean además con `FOR UPDATE SKIP LOCKED`. Probado con dos instancias del
  servicio sobre una misma base de datos. El saldo en sí se lee antes del bloqueo (nunca se llama al proveedor reseller mientras se
  lo mantiene); una lectura obsoleta solo puede hacer el control más conservador respecto de reservas más nuevas, y
  el saldo real se vuelve a leer justo antes de cada pedido al proveedor reseller.
- **Endpoint de liberación** (S, E, D): deshabilitado (404) sin `OT_FINANCE_RELEASE_TOKEN` (≥ 32 caracteres) o con
  el control apagado; comparación en tiempo constante de digests sha256; límite de tasa por IP antes de la
  autenticación; cuerpo estricto de 1 KiB. Un token robado solo puede disparar lo que finanzas puede hacer de todos
  modos: activar pedidos pagados que cubren el saldo real y los topes; no puede elegir pedidos, montos ni
  destinatarios. Las respuestas contienen solo ids de pedido y cifras en la moneda de la cuenta. No abre los
  endpoints de topes/tipo de cambio (token separado, abajo).
- **Clave API del proveedor reseller** (I): secreta, redactada por nombre de clave y por el patrón de valor
  `api-key=`/`auth-userid=`; nunca aparece en mensajes de error; la URL de saldo la lleva tal como documenta el proveedor reseller, así
  que nosotros nunca la registramos; a través del proxy de reenvío HTTPS se tuneliza (CONNECT), de modo que el proxy
  solo ve `host:443`. La URL base es solo https.
- **Proxy de reenvío** (S, I, D): `OT_RC_PROXY_URL` (con credenciales) es un secreto: se valida al arrancar sin
  mostrarlo, se redacta por clave y por el patrón de credenciales en URL, y nunca se registra (los errores del proxy
  se reducen a su nombre). Solo el adaptador del proveedor reseller tiene el dispatcher del proxy (no hay dispatcher global ni
  `HTTP(S)_PROXY`), así que un proxy comprometido o que registre tráfico no puede observar el tráfico de ningún otro
  proveedor (probado). Producción sin el proxy nunca recurre a una llamada directa (que el proveedor reseller rechazaría desde una IP
  no permitida y que podría filtrar la clave por una ruta inesperada): las llamadas fallan cerradas
  (`rc_proxy_not_configured`), los pedidos quedan pendientes/en espera y las alertas `rc.proxy.missing` (correo,
  webhook, tarea del directorio) se limitan a una cada 12 h.
- **Webhook de finanzas** (S, T, I): HMAC-SHA256 sobre `"<t>.<raw body>"` con un secreto de ≥ 32 caracteres; el
  payload se limita a referencia del pedido, SKU, cantidad, plazo, cifras en la moneda de la cuenta (y, para eventos
  de topes/tipo de cambio, los valores anterior/nuevo, solicitante, motivo e id de solicitud) y la razón social;
  nunca un token ni una clave; como máximo un reintento, timeout de 5 s, desacoplado de la ruta del dinero. Los
  receptores deben comprobar la marca de tiempo y deduplicar por id de entrega (repetición).
- **Spam de alertas / bombardeo de correo** (D): alertas de saldo bajo como máximo una cada 12 h (reclamo atómico en
  la base de datos); alertas de SLA y avisos de demora al cliente una vez por pedido (`sla_breached_at` atómico);
  alertas de espera una vez por cada entrada al estado; los destinatarios provienen de la configuración (finanzas)
  o del propio correo del cliente registrado.
- **Promesa al cliente** (T, R): el texto del aviso está fijado en el código (es-BO) y su aceptación se guarda con
  marca de tiempo antes de cualquier QR; se indica a los agentes que lo lean textualmente. Los correos de licencia
  activa y de demora en la activación al cliente también son textos fijos generados por el código, disparados solo
  por el código (activación, incumplimiento del SLA) y enviados directamente al correo del cliente registrado, sin
  aprobación del directorio.
- **Confusión de monedas** (T): cada monto del proveedor lleva o implica la moneda de la cuenta
  (`OT_RC_ACCOUNT_CURRENCY`, la moneda en la que realmente está la billetera). La etiqueta de moneda de la API de
  saldo puede diferir de ella; solo se acepta la etiqueta configurada (`OT_RC_REPORTED_CURRENCY_LABEL`) y se lee
  en la moneda de la cuenta, sin convertir — cualquier otra etiqueta nunca se compara (falla cerrado como ilegible,
  `rc_currency_mismatch`); los controles y las filas del libro mayor guardan su moneda y las sumas nunca mezclan
  monedas; los topes (USD) se convierten con aritmética entera exacta; un costo de respaldo convertido se redondea
  hacia arriba. Los costos reales del proveedor reseller se quedan en la configuración del despliegue, nunca en el repositorio.
- **Superficie de administración de topes / tipo de cambio** (S, T, E, R, D): `GET/POST /admin/rc/limits` y
  `/admin/rc/fx-rate` existen solo con el control encendido y `OT_RC_LIMITS_ADMIN_TOKEN` (≥ 32 caracteres) definido,
  un token **separado**: el token de liberación se rechaza ahí y este token lo rechaza el endpoint de liberación (la
  configuración rechaza valores iguales). Comprobación en tiempo constante, límite de tasa por IP antes de la
  autenticación, cuerpos estrictos de ≤ 2 KB, el token nunca se muestra ni se registra; las CLI necesitan la
  credencial del directorio. **Limitadores del radio de impacto**: techos fijos en el entorno
  (`OT_RC_LIMITS_CEILING_*`; cambiarlos requiere un redespliegue del propietario) rechazan topes mayores y recortan
  los guardados; pedido ≤ día; los aumentos temporales duran ≤ 30 días y se revierten automáticamente; los cambios de
  tipo de cambio de más de ±10 % necesitan `force` más un motivo de ≥ 20 caracteres (registrado `forced = true`) y
  los límites absolutos `OT_RC_FX_MIN/MAX` se aplican incluso con force. Por lo tanto, un token de administración
  robado puede como mucho subir el gasto automático hasta los techos (siempre se requiere saldo real, solo pedidos
  pagados), y cada cambio envía un correo a finanzas y dispara de inmediato un webhook firmado. **Repudio**: cada
  cambio real es una fila de `rc_admin_audit`, de solo inserción (un trigger rechaza UPDATE/DELETE/TRUNCATE), con
  solicitante, motivo, id de solicitud, actor y valores anterior/nuevo; idempotente por id de solicitud, con los
  cambios concurrentes serializados bajo el bloqueo del estado de saldo (probado en Postgres). Política (runbook): el
  agente CEO cambia los topes solo a pedido explícito del propietario y actualiza el tipo de cambio una vez por día
  hábil, únicamente desde la página oficial del BCB.
- **Tipo de cambio obsoleto** (T, D): una tasa de más de 72 h sigue aplicándose (bloquear las ventas sería peor) y
  genera una alerta `rc.fx_rate.stale` limitada; sin una tasa guardada se aplica la de respaldo del entorno, y
  producción no arranca sin ella (`OT_RC_FX_USD_BOB_FALLBACK`), así que el sistema nunca arranca sin una.
- **Renovación automática del proveedor reseller** (T): el proveedor reseller renueva automáticamente por defecto y debitaría la billetera antes del
  vencimiento sin un pedido pagado. Cada llamada de pedido envía `auto-renew=false`; una respuesta que la indique
  encendida crea una tarea `escalation` por pedido y una alerta limitada a finanzas. No se llama a ningún endpoint
  no verificado del proveedor reseller para cambiarla (brecha: se apaga a mano en el panel del proveedor).
- **Avisos al cliente en la activación** (T, I, R): el aviso de "licencia activa" lo genera el código (sin
  entrada de agentes), se envía solo para un pedido `active` (también es una regla `never` de la política de envío
  para la plantilla de WhatsApp), una vez por pedido (fila única `order_notices` escrita en la transacción de la
  activación, reclamo con lease, clave de idempotencia del correo; el paso de WhatsApp es como máximo una vez):
  las repeticiones, las liberaciones concurrentes y las réplicas no pueden saturar al cliente. El correo sale sin
  aprobación del directorio, como ya lo hacía la ruta de liberación (mismo estado documentado que los demás avisos
  transaccionales del control); la plantilla de WhatsApp pasa por la política de envío normal y se envía solo
  mientras WhatsApp Manager la reporta APPROVED / UTILITY (llamada de solo lectura a Graph con el token existente,
  falla cerrada, solo se registran códigos de motivo). Un barrido de recuperación ante caídas vuelve a ejecutar el
  `advance` protegido para pedidos pagados cuyo paso de activación nunca corrió; nunca toca `provisioning`
  (posible compra al proveedor reseller) ni pedidos retenidos.

### 22. Estado público del pago y reanudación web: id de conversación como portador (S, I, E, D)

_Dos rutas sin autenticación para el widget del sitio: `GET /public/web-agent/payment-status?cid=` y
`POST /public/web-agent/resume` (detalles: [channels/elevenlabs.es.md](channels/elevenlabs.es.md))._

- **Portador:** la clave es el id de conversación de ElevenLabs, un valor de alta entropía que solo conocen el
  navegador del cliente y ElevenLabs (y que el agente envía como `X-Correlation-Id`). Quien lo tiene solo se entera
  de lo que el cliente ya ve en ese chat.
- **Qué revelan:** el estado del pago devuelve exactamente `{status, domain}` (status a partir de estados del pedido
  fijados por código; el dominio solo si es un hostname simple) — sin ids, montos, nombres ni correos. La
  reanudación devuelve un token de traspaso de un solo uso (motivo `web_resume`, 15 min, solo se guarda su sha256,
  uno nuevo revoca el anterior no usado, ≤ 10 por lead en 24 h, emitido solo para un lead vigente con un pedido de
  las últimas 24 h que no esté cancelado ni vencido). Canjearlo revela lo mismo que cualquier traspaso (nombre
  visible del lead, idioma, casos abiertos, ids de pedidos; sin mensajes) y solo a `web_attention`. Ningún agente
  puede emitir `web_resume` (`create_handoff_link` acepta solo motivos de WhatsApp). El token en claro nunca se
  guarda ni se registra.
- **Sin oráculo:** cid desconocido, conversación sin vínculo, lead borrado y sin pedido que califique dan el mismo
  cuerpo (`{status:'none', domain:null}` / `{status:'none'}`). Los cids malformados reciben `400`.
- **Enumeración y abuso:** formato estricto del cid, límite por IP (`PUBLIC_PAYMENT_STATUS_RATE_LIMIT_PER_MINUTE`, 60
  por defecto, cubetas separadas por ruta) más un freno de fallos de 20/min por IP para consultas de cids sin
  vínculo (en proceso; misma regla `TRUST_PROXY` que la ruta de estado), CORS limitado a los orígenes configurados,
  `no-store`, cuerpo JSON estricto de 512 bytes en la reanudación. Residual: a un adivinador distribuido lo acota la
  entropía del cid, no el freno.
- **Integridad:** ambas son de solo lectura respecto de pedidos y pagos; nunca llaman al proveedor de la pasarela de
  pagos y solo reflejan estados escritos por el webhook verificado y la entrega. La reanudación solo escribe una
  fila de traspaso (y, al canjearse, un vínculo conversación → lead).

### 23. Correo o celular de contacto mal escrito o ajeno (S, I, T)

_Regla del dueño (14 dic 2026): un correo siempre se verifica con un código de un solo uso; un celular escrito en el
chat web también; solo el número del remitente de WhatsApp se acepta tal cual. Código: `ContactVerificationService`,
`send_contact_code` / `verify_contact_code`, migración 014._

- **Amenaza:** el cliente escribe mal su correo (o el agente registra el de otra persona), paga el QR, no puede entrar
  a «Mi cuenta» (el ingreso es con código por correo) y la factura, la confirmación del pago, los avisos de licencia y
  el acceso a la cuenta le llegan a un desconocido.
- **Mitigación, aplicada en código:** `create_quote` / `request_renewal_quote` se niegan (`email_not_verified`)
  hasta que haya un correo verificado en la conversación (después de la elegibilidad, antes de crear nada);
  `set_contact_details` y `invoice_email` de `set_billing_details` solo aceptan direcciones verificadas
  (`email_not_verified` / `phone_not_verified`); `issue_charge` rechaza un contacto sin su sello de verificación
  (`order_contacts.email_verified_at` / `phone_verified_at`). Un cliente ligado a la conversación desde «Mi cuenta»
  usa sus contactos verificados; el correo de factura del portal debe ser uno de ellos. Los contactos verificados de
  la compra pasan a la cuenta como verificados y la factura va a la dirección verificada.
- **Vinculación:** códigos y pruebas quedan ligados al lead Y a la conversación (HMAC del `X-Correlation-Id`, o de la
  identidad del agente + lead); un código o prueba de una conversación no sirve en otra. Las pruebas duran 24 h.
- **El modelo nunca ve el código:** los resultados traen solo estado, dirección enmascarada y texto; el código viaja
  por correo (o plantilla de autenticación de WhatsApp) al cliente. Se guardan solo HMAC (`AUTH_CODE_PEPPER`), nunca
  la dirección, el código ni el id de conversación; los logs solo registran el resultado.
- **Adivinanza y abuso:** 6 dígitos, `AUTH_OTP_TTL_MINUTES` (10) y `AUTH_OTP_MAX_ATTEMPTS` (5) por código, intentos
  contados atómicamente antes de comparar, un solo uso, un código nuevo anula el anterior; como máximo
  `OTP_FAILURES_PER_EMAIL_DAY` (15) códigos incorrectos por dirección y día; envíos limitados por dirección
  (`AUTH_OTP_PER_EMAIL_15MIN` / `_DAY`) y por conversación (5 por hora), contados en la base de datos. Códigos de error
  distintos (incorrecto, vencido, demasiados intentos, límite de envíos, no solicitado).
- **Falla cerrada:** sin `AUTH_CODE_PEPPER` o sin envío de correo no se puede cotizar
  (`email_verification_unavailable`, aviso al arrancar). Sin una plantilla AUTHENTICATION de WhatsApp aprobada
  (`WHATSAPP_CONTACT_CODE_TEMPLATE`) un celular escrito se rechaza (`phone_verification_unavailable`) y la compra web
  sigue solo con el correo verificado.
- **Residual:** el correo con el código es un envío directo (como el código de ingreso, sin aprobación del directorio);
  el cliente puede dar una dirección que controla pero casi no lee; el correo del administrador en el dominio nuevo no
  se verifica con código (ese buzón no existe antes de la activación; se confirma dos veces por escrito).

### 24. Códigos de descuento de un solo uso: adivinar, enumerar, doble uso, alterar el precio (S, T, I, E)

_Pedido del dueño (16 dic 2026): códigos alfanuméricos de un solo uso creados por el dueño, cada uno asociado a una
compra exacta y a un total final fijo. Código: `DiscountCodeService`, `apply_discount_code` / `remove_discount_code`,
endpoint de administración `/admin/discount-codes`, migración 015._

- **Amenaza — adivinar / enumerar:** un cliente (o un agente con inyección de instrucciones) prueba códigos hasta que
  uno funcione, o usa las respuestas para saber cuáles existen. **Mitigación:** los códigos desconocidos, mal formados
  y desactivados comparten un error y un texto (`discount_code_invalid`); cada fallo (incluidos «usado» y «otra
  compra») es un evento `rejected` contado en la base de datos y se rechaza después de 5 por pedido o conversación y
  10 por lead en 24 h (`discount_code_rate_limited`, también para un código válido); el agente nunca ve una lista de
  códigos ni repite uno. Residual: `discount_code_does_not_match_purchase` confirma que el código existe (pedido: el
  cliente debe saber para qué compra es); cuenta como fallo.
- **Amenaza — doble uso / carreras:** dos clientes aplican el mismo código, o el mismo código se paga dos veces.
  **Mitigación:** cada cambio de estado es una actualización condicional (`active → reserved` solo desde `active`,
  `→ used` solo por el pedido que lo reservó o con el código aún activo, dentro de la transacción del pago
  verificado); un índice único parcial permite una sola reserva viva por pedido; aplicaciones concurrentes tienen un
  solo ganador (tests unitarios con `Promise.all`, test de integración en Postgres). Un código reservado por un pedido
  abierto se rechaza para cualquier otro cliente.
- **Amenaza — alterar el precio:** un agente pasa un monto, o se aplica un código después del QR y el monto pagado no
  coincide con la cotización. **Mitigación:** la herramienta recibe solo el id de la cotización y el código (ningún
  monto); el total fijo sale de la fila creada por el administrador; la cotización cambia solo mientras no tiene cobro
  (bloqueo de fila + `NOT EXISTS charges`) e `issue_charge` relee la cotización después de insertar su cobro, así el
  QR, la verificación del monto del webhook (cotización = cobro = pago), la factura y el libro coinciden. Después del
  QR: `discount_code_charge_already_issued`.
- **Amenaza — reservas trabadas o robadas:** una cotización abandonada retiene un código para siempre.
  **Mitigación:** un pedido que vence, se cancela o queda retenido por un cobro fallido libera su código en la misma
  transacción; un barrido cada 5 minutos libera las reservas de cotizaciones/QR vencidos; otra cotización del mismo
  lead sin QR toma el código. Un pedido pagado cuyo código se liberó lo recupera si sigue activo; si no, evento
  `use_conflict` y tarea `payment_review` (el pago nunca se rechaza).
- **Amenaza — filtrar códigos:** **Mitigación:** los valores se guardan normalizados en `discount_codes` y solo los
  muestra el endpoint de administración protegido (token propio `OT_DISCOUNT_ADMIN_TOKEN`, comparación en tiempo
  constante, límite antes de autenticar, cuerpos estrictos, valores nunca repetidos en errores); nunca en logs,
  auditoría, tareas del directorio, analítica ni resultados de herramientas (el resultado lee montos, no el código);
  los eventos guardan un sha256 de la clave de conversación y nunca el valor intentado. El `GET` de administración
  acepta el id (`dsc_…`) para no poner valores en URLs.
- **Amenaza — se salta la pregunta:** un agente (un modelo más chico que sigue un `next_step` que apuntaba a
  `issue_charge`) emite el QR sin preguntar «¿Tienes un código de descuento?» y un cliente con código paga el total
  completo (visto en un e2e local de WhatsApp el 17 dic 2026). **Mitigación:** el `issue_charge` de MCP rechaza el
  primer QR de una cotización sin código con `discount_step_required` (sin fila de cobro ni llamada al proveedor;
  después de las verificaciones de condiciones, contacto, factura y datos del administrador) hasta que
  `apply_discount_code`, `remove_discount_code` o `decline_discount_code` lo resuelvan (`quotes.discount_step_done_at`,
  migración 016). La renovación desde el portal «Mi cuenta» (sin conversación ni campo de código) no se bloquea.

## Riesgos residuales y puntos abiertos

| Punto                                                                                                                                                                                                                                                        | Estado                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| El contrato de Kaia Pay es provisional y no está verificado contra el servidor real                                                                                                                                                                          | TODO-sync-with-kaia-pay                                                                                                                                                                                                                                                                                                                                                                                                                 |
| La forma de la respuesta de `/v1/limits` no está documentada (parser tolerante, falla cerrado)                                                                                                                                                               | TODO-sync-with-kaia-pay                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Nombres/unidades de los campos del payload de liquidación; envoltorio del cuerpo del webhook más allá de los encabezados                                                                                                                                     | TODO-sync-with-kaia-pay                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Códigos de error para un comercio inactivo; campos adicionales del libro mayor; cualquier unión a nivel de transacción para las liquidaciones                                                                                                                | TODO-sync-with-kaia-pay                                                                                                                                                                                                                                                                                                                                                                                                                 |
| El limitador de tasa es en proceso; varias réplicas multiplican el límite efectivo por agente (los eventos de pago se reclaman con `FOR UPDATE SKIP LOCKED`, así que el worker es seguro entre réplicas)                                                     | Limitador compartido delante si hace falta                                                                                                                                                                                                                                                                                                                                                                                              |
| Un agente totalmente comprometido por inyección de prompts aún puede enviar borradores, abrir casos y crear cotizaciones dentro de su rol                                                                                                                    | Aceptado; el directorio revisa los borradores y las excepciones                                                                                                                                                                                                                                                                                                                                                                         |
| Un agente comprometido intenta desbloquear envíos `auto` (falsificar mensajes entrantes, otorgar consentimiento, cerrar casos de dinero/legales)                                                                                                             | Mitigado (revisión 2026-12-01, M2): solo la identidad no LLM `channel_gateway` crea mensajes entrantes verificados (hilos de clientes, ventanas de respuesta); los consentimientos otorgados por agentes LLM necesitan un mensaje entrante verificado como evidencia; los casos de dinero/legales solo se cierran con `pnpm board resolve-case`. Residual: el propio puente de canal debe ser confiable y su token debe estar protegido |
| Los campos de texto libre (motivos de escalamiento, motivos de tareas del directorio, notas de casos) pueden contener datos personales escritos por agentes                                                                                                  | Mitigado en el borrado (casos eliminados, motivos de escalamiento redactados); minimiza los datos personales en el texto libre                                                                                                                                                                                                                                                                                                          |
| El correo con el OTP se envía sin aprobación del directorio (excepción documentada a la regla de salientes)                                                                                                                                                  | Aceptado: aprobado por el propietario (6 dic 2026) como excepción documentada (iniciado por el usuario, solo de seguridad, sin marketing); `AUTH_OTP_DIRECT_SEND=false` lo apaga y desactiva el inicio de sesión por correo                                                                                                                                                                                                             |
| Las filas de facturas/recibos conservan la razón social y el NIT después del borrado del titular                                                                                                                                                             | Aceptado: registros tributarios, unos 5 años desde `issued_on` (`TAX_INVOICE_RETENTION_YEARS`), a confirmar con un abogado; todavía sin borrado automático (seguimiento después de la confirmación legal)                                                                                                                                                                                                                               |
| Los límites por IP del portal son en proceso (varias réplicas los multiplican); los límites por correo están en la base de datos                                                                                                                             | Aceptado; limitación de tasa en el WAF/proxy delante                                                                                                                                                                                                                                                                                                                                                                                    |
| Relay público y no autenticado de analítica de la landing (`POST /public/analytics/event`): clientes que no son navegadores pueden falsificar un Origin permitido y enviar eventos falsos de la lista de permitidos                                          | Aceptado (solo datos de tendencia, sin efecto de negocio); mitigado con lista de orígenes permitidos, tope de cuerpo, límite de tasa por IP (en proceso), nombres/propiedades de evento en lista de permitidos, sin reenvío de datos personales/IP, reenvío fire-and-forget                                                                                                                                                             |
| `/healthz` es solo una comprobación de vida (no prueba la base de datos)                                                                                                                                                                                     | Aceptado                                                                                                                                                                                                                                                                                                                                                                                                                                |
| El texto de las preguntas de brechas de la base de conocimiento aún puede contener el nombre de un cliente o un formato de identificador inusual después de la redacción automática                                                                          | Aceptado; no se vincula a una persona, se purga por retención, se indica a los agentes que no incluyan nombres                                                                                                                                                                                                                                                                                                                          |
| Los patrones de redacción pueden no reconocer todos los formatos de secretos específicos de cada proveedor                                                                                                                                                   | Mantén los secretos fuera de los campos de log; amplía los patrones según haga falta                                                                                                                                                                                                                                                                                                                                                    |
| Al proveedor de facturación se llega por correo (sin API): no hay clave de idempotencia del lado del proveedor; las respuestas se asocian por referencia de solicitud y Message-ID                                                                           | Mitigado: un job por cobro, los reintentos reutilizan el mismo Message-ID, nunca un reenvío automático; las respuestas sin correspondencia o inválidas van a una persona (docs/siat-invoicing.es.md §5, §11); valida con la prueba de humo (§16) antes de `INVOICING_ENABLED=true`                                                                                                                                                      |
| Las herramientas de facturación en una conversación attention/web no vinculada aceptan cualquier id de pedido (como las demás herramientas de pedidos): un agente manipulado que conozca el id de otro pedido podría fijar su correo de factura antes del QR | Aceptado (los ids de pedido son UUID aleatorios; solo antes del QR; el modo de aprobación muestra el destinatario al directorio). Opción: restringirlo al lead de la conversación                                                                                                                                                                                                                                                       |
| El correo de la factura enviado directamente (`INVOICE_EMAIL_DIRECT_SEND=true`) es otra excepción a la aprobación de salientes                                                                                                                               | Aceptado: el propietario decidió que la entrega de facturas sea automática en producción (`true`); el valor por defecto del código, `false`, mantiene la aprobación del directorio. Plantilla fija, el propio documento fiscal del cliente, sin marketing                                                                                                                                                                               |
| Los avisos del proveedor reseller al cliente (licencia activa, demora en la activación) se envían directamente sin aprobación del directorio                                                                                                                 | Texto fijo generado por el código, solo al correo del cliente registrado, disparado solo por el código (activación, incumplimiento del SLA una vez por pedido), sin marketing; solo con `OT_RC_ENABLED=true`                                                                                                                                                                                                                            |
| Los formatos de respuesta del proveedor reseller no están verificados; la lectura del saldo lleva la clave API en su URL (como documenta el proveedor reseller)                                                                                              | Verifica con una primera llamada desde la IP permitida antes de habilitarlo; el proxy de reenvío tuneliza HTTPS (CONNECT) y no debe registrar las líneas de solicitud (docs/reseller-provider-balance.es.md §9a, §10)                                                                                                                                                                                                                   |
| El token de liberación de finanzas es un secreto bearer estático                                                                                                                                                                                             | Rótalo mediante la configuración; el endpoint tiene límite de tasa y se limita a lo que permiten el saldo real y los topes                                                                                                                                                                                                                                                                                                              |
