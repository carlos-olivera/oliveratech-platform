# Política de seguridad

[English](SECURITY.md) · [Español](SECURITY.es.md)

## Reportar una vulnerabilidad

Reporta las vulnerabilidades **de forma privada** a través de GitHub:

1. Abre la pestaña **Security** del repositorio.
2. Elige **Report a vulnerability** (reporte privado de vulnerabilidades / avisos de seguridad de GitHub).
3. Describe el problema, la versión o commit afectado, los pasos para reproducirlo y el impacto.

**No** abras issues, pull requests ni discusiones públicas sobre problemas de seguridad, y no incluyas datos
reales de clientes, secretos ni credenciales de pago en los reportes. Los mantenedores acusarán recibo del
reporte en el hilo del aviso, coordinarán una corrección y te darán crédito si lo deseas.

## Versiones con soporte

El proyecto está en fase previa a 1.0. Solo la **última versión 0.x** recibe correcciones de seguridad.

| Versión      | Soporte |
| ------------ | ------- |
| última 0.x   | sí      |
| 0.x antiguas | no      |

## Resumen del modelo de amenazas

El sistema ejecuta agentes de IA sobre flujos de dinero real, así que las principales preocupaciones son:
inyección de prompts a través del texto del cliente, notificaciones de pago falsificadas o repetidas, escalada
de privilegios mediante herramientas MCP, fuga de datos personales (PII), envenenamiento de la base de
conocimiento, compromiso de la cadena de suministro y denegación de servicio. El análisis completo, las
mitigaciones y los riesgos residuales están en [docs/threat-model.es.md](docs/threat-model.es.md).

Respuestas centrales del diseño:

- **Los agentes no pueden mover dinero ni cambiar estados.** Ninguna herramienta MCP acepta montos, precios,
  tipo de cambio, moneda, estado de pago ni estado del pedido. Las capacidades prohibidas (`payment:mark_paid`,
  `order:set_state`, `ledger:write`, `refund:issue`, `webhook:configure`, `agent:manage`, `privacy:erase`, …) se
  hacen cumplir con una prueba sobre todo el catálogo de herramientas.
- **Solo los webhooks verificados marcan pagos.** Ver más abajo.
- **Fallo cerrado** (fail closed) ante secretos faltantes, límites del proveedor ilegibles, discrepancias de
  monto/moneda y políticas faltantes.

## Manejo de secretos

- No existen secretos por defecto; cada secreto proviene del entorno y se valida al arrancar. Los mensajes de
  error nombran variables, nunca valores.
- Secretos en alcance: `KAIA_PAY_API_KEY`, `KAIA_PAY_WEBHOOK_SECRET`, `KAIA_PAY_WEBHOOK_SECRET_PREVIOUS`,
  `EMBEDDINGS_API_KEY`, credenciales de `DATABASE_URL`, tokens bearer de agentes, `BOARD_TOKEN`, `AUTH_CODE_PEPPER`,
  `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET`, `GOOGLE_OAUTH_CLIENT_SECRET`, `OT_RC_API_KEY` (y `OT_RC_AUTH_USERID`),
  `OT_RC_PROXY_URL`, `OT_GROKBOT_FINANCE_WEBHOOK_SECRET`, `OT_PAYMENT_ALERT_WEBHOOK_TOKEN`, `OT_FINANCE_RELEASE_TOKEN`, `OT_RC_LIMITS_ADMIN_TOKEN` (debe
  ser distinto del token de liberación), `WHATSAPP_APP_SECRET`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_VERIFY_TOKEN`,
  `ELEVENLABS_WEBHOOK_SECRET` (y `_PREVIOUS`), `ELEVENLABS_API_KEY`, `WEB_SUBJECT_PEPPER`, `POSTHOG_API_KEY`,
  `ANALYTICS_PSEUDONYM_KEY`. Guárdalos en un gestor de secretos; nunca hagas commit de `.env`, de tablas de
  precios reales ni de la KB privada (todo está en git-ignore).
- Los tokens de agente son valores aleatorios de 256 bits que `pnpm board create-agent` muestra una sola vez;
  solo se guarda su SHA-256. La credencial del directorio (board) se verifica comparando SHA-256(`BOARD_TOKEN`)
  con `BOARD_TOKEN_SHA256` en tiempo constante.
- El logger censura claves sensibles (tokens, secretos, authorization, firmas, datos de contacto, cuerpos de
  mensajes) y patrones (tokens bearer, JWT, correos, números con forma de teléfono) antes de escribir.

## Verificación de webhooks

- Cabecera de firma `t=<unix>,v1=<hex>`; HMAC-SHA256 con el secreto del webhook sobre `"{t}.{raw_body}"`
  usando el cuerpo **crudo** de la solicitud; comparación en tiempo constante; se aceptan varios valores `v1`
  durante la rotación del proveedor; nuestro secreto anterior (`KAIA_PAY_WEBHOOK_SECRET_PREVIOUS`) se acepta
  durante nuestra rotación.
- Tolerancia de marca de tiempo `KAIA_PAY_WEBHOOK_TOLERANCE_SECONDS` (por defecto 300 s).
- Los ids de evento (`evt_…`) se deduplican con una restricción única en la base de datos.
- Sin secreto configurado ⇒ se rechaza todo webhook.
- Solo `charge.paid` con coincidencia exacta de cobro, monto y moneda puede marcar un pedido como pagado. Las
  consultas de estado al proveedor nunca lo hacen. Las capturas de pantalla o las afirmaciones del cliente
  nunca son prueba de pago.

Detalles: [docs/payments-kaia-pay.es.md](docs/payments-kaia-pay.es.md).

Salientes (firmamos nosotros): el webhook de finanzas (`OT_GROKBOT_FINANCE_WEBHOOK_URL`) lleva
`X-OT-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`; los receptores deben verificarla
sobre el cuerpo crudo con una tolerancia de marca de tiempo y deduplicar por `X-OT-Delivery`. El endpoint de
liberación de finanzas `POST /admin/rc/release-pending` existe solo con `OT_RC_ENABLED=true` y
`OT_FINANCE_RELEASE_TOKEN` definido; el token Bearer se compara en tiempo constante y la ruta tiene límite de
tasa por IP. Los endpoints de administración de topes/tipo de cambio `GET/POST /admin/rc/limits` y
`GET/POST /admin/rc/fx-rate` existen solo con `OT_RC_ENABLED=true` y su propio `OT_RC_LIMITS_ADMIN_TOKEN` (nunca
el token de liberación, y viceversa); misma verificación en tiempo constante y límite de tasa por IP antes de la
autenticación, cuerpos estrictos, cambios auditados y acotados por techos definidos en el entorno. Las
credenciales del proveedor reseller nunca se registran en logs (la lectura del saldo las lleva en la query
string: pon delante solo un proxy de salida con túnel CONNECT). Consulta
[docs/reseller-provider-balance.es.md](docs/reseller-provider-balance.es.md).

## Portal de clientes ("Mi cuenta")

- Sin contraseñas: códigos de un solo uso por correo (guardados con HMAC, 10 min, 5 intentos, con límite de
  tasa, respuestas genéricas) y Google OIDC opcional (PKCE, state, nonce, ID token verificado). Sesiones: cookie
  `__Host-`, HttpOnly, Secure, SameSite=Lax, se guarda su sha256, 12 h absolutas / 30 min de inactividad,
  rotada al iniciar sesión.
- Todo cambio de estado: verificación de mismo origen más un token CSRF ligado a la sesión. CSP estricta, sin
  JavaScript, no-store.
- Los cambios sensibles de la cuenta nunca son automáticos: abren un caso para una persona. Lo mismo ocurre al
  cerrar la cuenta / borrar los datos: primero se cancela el servicio con el proveedor mayorista, y
  `erase-subject` se aplaza hasta que eso ocurra.
- Inicio de sesión con Google solo para un correo de contacto verificado (la sesión queda ligada a él); sin
  acceso a todo el dominio ni de solo lectura.
- Los códigos de inicio de sesión son una excepción documentada a "los mensajes salientes requieren aprobación"
  (decisión del propietario, 6 dic 2026); los correos de facturación SIAT son las otras (ver más abajo).
- Detalles y amenazas: [docs/customer-accounts.es.md](docs/customer-accounts.es.md), modelo de amenazas §19.

## Facturación tributaria (SIAT)

- Las facturas se solicitan por correo al proveedor de facturación únicamente desde el worker de facturación
  tras un pago verificado, exactamente una vez por cobro (outbox transaccional, un solo trabajo vivo por cobro,
  una referencia `OT-FAC` única, Message-ID y clave de idempotencia de Resend reutilizados en los reintentos,
  leases con `SKIP LOCKED`, aceptación de la respuesta con compare-and-set). Ninguna herramienta MCP puede
  solicitar, reenviar, anular, aceptar respuestas ni agregar líneas (`invoice:issue`, `invoice:void` están
  prohibidas); esos son comandos de la CLI del directorio, y las anulaciones requieren un caso abierto.
- Las solicitudes de factura se envían automáticamente solo a la única dirección del proveedor configurada
  (excepción documentada). La entrega de la factura emitida al correo de facturación del cliente también es
  automática en producción (`INVOICE_EMAIL_DIRECT_SEND=true`, decisión del propietario, excepción documentada);
  con el valor por defecto del código (`false`) ese correo espera la aprobación del directorio como los demás
  mensajes salientes.
- Respuestas del proveedor: webhook verificado con Svix y protegido contra repeticiones; lista de remitentes
  permitidos más DMARC o DKIM alineado; descarga de adjuntos protegida contra SSRF y con tamaño limitado;
  verificaciones acotadas del PDF (nunca se renderiza); las respuestas sin coincidencia, en conflicto o
  duplicadas van a una persona, nunca a un cliente.
- Los montos provienen solo del cobro pagado y de la cotización, y deben cuadrar al centavo. Los datos del
  emisor son configuración en tiempo de ejecución; los datos del comprador, las direcciones y los secretos
  nunca se registran en logs; los PDF se guardan con su sha256 en una tabla de solo inserción. El proveedor
  `mock` se rechaza en producción.
- Detalles: [docs/siat-invoicing.es.md](docs/siat-invoicing.es.md), modelo de amenazas §20.

## Verificación de webhooks (Resend)

- `POST /webhooks/email/resend` existe solo con `INVOICE_INBOUND_ENABLED=true` y `RESEND_WEBHOOK_SECRET`.
  Cabeceras Svix, HMAC-SHA256 sobre `${svix-id}.${svix-timestamp}.${raw body}`, tiempo constante, ±5 min; los
  ids de entrega y los ids de correos recibidos son únicos (las repeticiones no tienen efecto); 401 si falla.

## Otros webhooks y endpoints públicos

- **WhatsApp** (`WHATSAPP_ENABLED=true`): `X-Hub-Signature-256` (HMAC-SHA256 del cuerpo crudo con
  `WHATSAPP_APP_SECRET`) verificado en tiempo constante antes de parsear; el handshake GET compara el verify
  token en tiempo constante; las entregas y los mensajes se deduplican. Modelo de amenazas §15.
- **Post-call de ElevenLabs** (`POST /webhooks/elevenlabs/post-call`, solo con `ELEVENLABS_ENABLED=true`): HMAC
  `ElevenLabs-Signature` sobre el cuerpo crudo, tiempo constante, tolerancia de marca de tiempo, se acepta el
  secreto anterior durante la rotación, idempotente por id de conversación; se ignoran los eventos de agentes
  fuera de `ELEVENLABS_AGENT_IDS`. El endpoint público `GET /public/web-agent/status` devuelve solo
  disponibilidad y límites configurados, con CORS limitado a los orígenes configurados y límite de tasa por IP.
  Modelo de amenazas §18.
- **Relay de analítica** (`POST /public/analytics/event`, activo con `POSTHOG_API_KEY` + `POSTHOG_HOST`,
  desactivado con `ANALYTICS_RELAY_ENABLED=false`): solo orígenes permitidos, esquemas de eventos estrictos con
  lista de permitidos, límite de tamaño del cuerpo y límite de tasa por IP; la IP nunca se registra, guarda ni
  reenvía, no se reenvía ninguna cabecera de la solicitud y no se establece ninguna cookie. Modelo de amenazas
  §16, [docs/analytics.es.md](docs/analytics.es.md).

## Mínimo privilegio

- **Agentes:** listas de herramientas permitidas por rol, denegación por defecto; la propia lista de
  herramientas se filtra por rol; cada llamada se vuelve a autorizar, tiene límite de tasa por agente y se
  audita (no se guardan argumentos ni resultados).
- **Personas:** las operaciones privilegiadas existen solo en la CLI del directorio, detrás de la credencial del
  directorio, más los endpoints `/admin/rc/*` protegidos por token de la compuerta de saldo del proveedor reseller
  (solo con `OT_RC_ENABLED=true`).
- **Base de datos:** ejecuta la aplicación con un rol que solo tenga `SELECT, INSERT` sobre `ledger_entries`, y
  ejecuta las migraciones con un rol separado ([docs/deployment.es.md](docs/deployment.es.md)). El libro mayor
  además rechaza `UPDATE`/`DELETE`/`TRUNCATE` con triggers.
- **Proveedor de pagos:** la API key del comercio se usa solo del lado del servidor; registrar el webhook es una
  acción del propietario/operaciones fuera del alcance de los agentes.

## Lista de endurecimiento para operadores

- `NODE_ENV=production` (activa las protecciones de arranque: Postgres obligatorio; se rechazan el proveedor de
  pagos falso, el proveedor de facturación mock y el bootstrap de desarrollo; se rechaza la KB de ejemplo; se
  exige una fuente de precios explícita; se exige `DNS_RESOLVER=node`).
- Terminación HTTPS delante del servicio; expón solo `/mcp`, las rutas de webhooks, `/healthz` y, cuando la
  función correspondiente está habilitada, `/cuenta` (portal), `/public/web-agent/status`,
  `/public/analytics/event` y `/admin/rc/*`. Define `TRUST_PROXY=true` solo detrás de un proxy que agregue
  `X-Forwarded-For`.
- Rota periódicamente los tokens de agente (`deactivate-agent` + `create-agent`) y los secretos de webhooks.
- Ejecuta `pnpm audit` y mantén las dependencias al día.
