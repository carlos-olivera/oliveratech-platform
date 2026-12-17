# Despliegue

[English](deployment.md) · [Español](deployment.es.md)

El servicio es un único proceso Node.js (servidor HTTP + worker de eventos de pago en el mismo proceso) más
algunos trabajos CLI puntuales, respaldado por PostgreSQL con `pgvector`. Se ejecuta en cualquier host de
contenedores genérico detrás de HTTPS.

## 1. Construir la imagen

El `Dockerfile` del repositorio es multietapa (instalación + `pnpm build` en una etapa de construcción, solo
dependencias de producción en la etapa de ejecución) y se ejecuta como usuario **no root**.

```bash
docker build -t oliveratech-platform:0.1.0 .
```

La imagen de ejecución contiene `dist/` y `migrations/`; `config/` (tabla de precios de ejemplo) y
`kb/examples/` solo se necesitan en desarrollo y no se copian. Las rutas se resuelven relativas a `dist/`.

| Propósito                   | Comando en la imagen                                                                            |
| --------------------------- | ----------------------------------------------------------------------------------------------- |
| Servicio                    | `node dist/main.js`                                                                             |
| Migraciones                 | `node dist/cli/migrate.js` (equivalente a `pnpm migrate`)                                       |
| Sincronización de la KB     | `node dist/cli/kb-sync.js --dir <path> --source <label> [--dry-run]`                            |
| Purga de privacidad         | `node dist/cli/privacy-purge.js [--dry-run]`                                                    |
| CLI del directorio          | `node dist/cli/board.js <command> …`                                                            |
| CLIs del proveedor reseller | `node dist/cli/rc-release.js`, `rc-sla-check.js`, `rc-reconcile.js`, `rc-limits.js`, `rc-fx.js` |

## 2. Entorno

`.env.example` documenta cada variable. La validación ocurre al arrancar (`src/config/env.ts`); si hay un error,
el proceso termina nombrando las variables (nunca sus valores).

| Variable                                                                | Valor por defecto               | Notas                                                                                                                                                                                                 |
| ----------------------------------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                                                              | `development`                   | `production` activa las protecciones de producción indicadas abajo                                                                                                                                    |
| `HOST` / `PORT`                                                         | `0.0.0.0` / `8080`              |                                                                                                                                                                                                       |
| `LOG_LEVEL`                                                             | `info`                          | `debug`, `info`, `warn`, `error`                                                                                                                                                                      |
| `STORAGE`                                                               | `memory`                        | `postgres` es obligatorio en producción                                                                                                                                                               |
| `DATABASE_URL`                                                          | —                               | obligatorio con `postgres`                                                                                                                                                                            |
| `DATABASE_SSL`                                                          | `false`                         | `true` verifica el certificado del servidor                                                                                                                                                           |
| `AUTH_MODE`                                                             | `token`                         | `token` (tokens por agente almacenados como hash) o `jwt`                                                                                                                                             |
| `JWT_ISSUER`, `JWT_AUDIENCE`, `JWT_JWKS_URL`                            | —                               | obligatorios con `jwt`; el JWKS debe ser https; `sub` = id del agente                                                                                                                                 |
| `JWT_ROLE_CLAIM`                                                        | `role`                          | claim que contiene el rol del agente                                                                                                                                                                  |
| `DEV_BOOTSTRAP_AGENTS`                                                  | `false`                         | solo desarrollo: un token por rol impreso en stderr; rechazado en producción                                                                                                                          |
| `PAYMENT_PROVIDER`                                                      | `fake`                          | `kaia-pay` en producción (`fake` se rechaza)                                                                                                                                                          |
| `KAIA_PAY_BASE_URL`                                                     | —                               | `https://sandbox.pay.kaialatam.com` o `https://api.pay.kaialatam.com`                                                                                                                                 |
| `KAIA_PAY_API_KEY`                                                      | —                               | secreto, `pbk_live_…` / `pbk_test_…`                                                                                                                                                                  |
| `KAIA_PAY_WEBHOOK_SECRET`                                               | —                               | secreto, `whsec_…`; sin él se rechaza todo webhook                                                                                                                                                    |
| `KAIA_PAY_WEBHOOK_SECRET_PREVIOUS`                                      | —                               | secreto, aceptado durante la rotación                                                                                                                                                                 |
| `KAIA_PAY_WEBHOOK_TOLERANCE_SECONDS`                                    | `300`                           | 30–900                                                                                                                                                                                                |
| `KAIA_PAY_QR_DURATION_MINUTES`                                          | valor por defecto del proveedor | 1–999                                                                                                                                                                                                 |
| `KAIA_PAY_MERCHANT_DISPLAY_NAME`                                        | —                               | ≤ 20 caracteres                                                                                                                                                                                       |
| `KAIA_PAY_MCP_URL`                                                      | —                               | solo documentación; el backend usa REST                                                                                                                                                               |
| `WEBHOOK_PATH`                                                          | `/webhooks/payments/kaia-pay`   |                                                                                                                                                                                                       |
| `PRICE_SOURCE`                                                          | `file`                          | `db` requiere Postgres; producción requiere `db` o un `PRICE_TABLE_FILE` explícito                                                                                                                    |
| `PRICE_TABLE_FILE`                                                      | tabla de ejemplo                | nunca hagas commit de tablas reales                                                                                                                                                                   |
| `QUOTE_VALIDITY_HOURS`                                                  | `24`                            | 1–720                                                                                                                                                                                                 |
| `CAP_MAX_QUANTITY`                                                      | `50`                            | si se supera ⇒ `awaiting_human`                                                                                                                                                                       |
| `CAP_MAX_AMOUNT_MINOR`                                                  | valor por defecto del código    | unidades menores de la moneda del cobro; si se supera ⇒ `awaiting_human`                                                                                                                              |
| `REPLY_WINDOW_HOURS`                                                    | `24`                            | ventana de respuesta automática tras el último mensaje entrante                                                                                                                                       |
| `PROVIDER_LIMITS_CACHE_SECONDS`                                         | `30`                            | 0–600                                                                                                                                                                                                 |
| `RETENTION_DAYS`                                                        | `365`                           | 30–3650                                                                                                                                                                                               |
| `DEFAULT_LOCALE`                                                        | `es`                            |                                                                                                                                                                                                       |
| `RATE_LIMIT_PER_MINUTE`                                                 | `60`                            | por agente, por proceso                                                                                                                                                                               |
| `MCP_MAX_BODY_BYTES`                                                    | `262144`                        |                                                                                                                                                                                                       |
| `WEBHOOK_MAX_BODY_BYTES`                                                | `65536`                         |                                                                                                                                                                                                       |
| `KB_MIN_CONFIDENCE`                                                     | `0.30`                          | ajustado para el embedder de hashing; reajústalo para un modelo real                                                                                                                                  |
| `KB_REQUIRED_POLICY_KEYS`                                               | `refunds,quote-validity`        |                                                                                                                                                                                                       |
| `KB_SEED_EXAMPLES`                                                      | `false`                         | rechazado en producción                                                                                                                                                                               |
| `EMBEDDINGS_PROVIDER`                                                   | `hashing`                       | u `openai-compatible` (+ `EMBEDDINGS_BASE_URL`, `EMBEDDINGS_API_KEY`, `EMBEDDINGS_MODEL`)                                                                                                             |
| `EMBEDDINGS_DIM`                                                        | `256`                           | debe ser 256 con Postgres                                                                                                                                                                             |
| `DNS_RESOLVER`                                                          | `node`                          | `offline` para pruebas                                                                                                                                                                                |
| `WORKSPACE_EXISTING_TENANT_MX_SUFFIXES`                                 | vacío                           | separados por comas                                                                                                                                                                                   |
| `WORKSPACE_MONTHLY_ENABLED`                                             | `false`                         | plan mensual de workspace (etapa 1): agrega el plazo de 1 mes; ver [products.es.md](products.es.md)                                                                                                   |
| `WHATSAPP_ENABLED`                                                      | `false`                         | canal WhatsApp Cloud API; consulta [whatsapp.es.md](whatsapp.es.md) para cada variable `WHATSAPP_*`                                                                                                   |
| `WHATSAPP_WEBHOOK_PATH`                                                 | `/webhooks/whatsapp`            | la ruta solo existe cuando está habilitado                                                                                                                                                            |
| `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_ACCESS_TOKEN` | —                               | secretos, obligatorios cuando está habilitado                                                                                                                                                         |
| `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_WABA_ID`                          | —                               | ids numéricos, obligatorios cuando está habilitado                                                                                                                                                    |
| `WHATSAPP_GRAPH_VERSION`                                                | `v27.0`                         | versión de la Graph API                                                                                                                                                                               |
| `WHATSAPP_FREE_SERVICE_MONTHLY` / `_WARN_AT`                            | `1000` / `800`                  | mensajes de servicio gratuitos al mes (mes UTC) y umbral de aviso                                                                                                                                     |
| `LICENSE_ACTIVE_WA_TEMPLATE`                                            | vacío                           | plantilla de utilidad del aviso de licencia activa; se envía solo mientras Meta la reporta APPROVED                                                                                                   |
| `WHATSAPP_CONTACT_CODE_TEMPLATE`                                        | vacío                           | plantilla AUTHENTICATION (botón para copiar el código) que envía el código que verifica un celular escrito en la web; vacía = no se verifican celulares (solo correo); requiere `WHATSAPP_ENABLED`    |
| `OT_WA_REQUIRE_CONTACT_EMAIL`                                           | `true`                          | las compras por WhatsApp también piden un correo de contacto confirmado antes del QR (la confirmación va por correo)                                                                                  |
| `ORDER_LOOKUP_CODE_KEY`                                                 | — (opcional, ≥ 32 caracteres)   | clave HMAC de los códigos de un solo uso de `find_my_order` (`send_order_lookup_code`); sin definir → derivada de `AUTH_CODE_PEPPER`; sin ninguna → la recuperación por código responde no disponible |
| `BOARD_TOKEN` / `BOARD_TOKEN_SHA256` / `BOARD_ACTOR`                    | —                               | solo para la CLI del directorio (consulta §6)                                                                                                                                                         |
| `POSTHOG_API_KEY` / `POSTHOG_HOST`                                      | —                               | analítica opcional; define ambas o ninguna; host https (p. ej. `https://eu.i.posthog.com`)                                                                                                            |
| `ANALYTICS_PSEUDONYM_KEY`                                               | —                               | secreto ≥ 32 caracteres; sin él PostHog sigue deshabilitado (aviso al arrancar)                                                                                                                       |
| `ANALYTICS_SWEEP_SECONDS`                                               | `300`                           | intervalo del barrido de abandono, 30–86400 (solo mientras la analítica está habilitada)                                                                                                              |
| `ANALYTICS_RELAY_ENABLED`                                               | `true`                          | relay de la landing (analytics.es.md §6); solo necesita `POSTHOG_API_KEY` + `POSTHOG_HOST`                                                                                                            |
| `ANALYTICS_RELAY_ORIGINS`                                               | obligatorio en producción¹      | orígenes https exactos sin ruta (sin patrón; no es `WEB_ALLOWED_ORIGINS`)                                                                                                                             |
| `ANALYTICS_RELAY_RATE_PER_MINUTE`                                       | `120`                           | por IP de cliente, 1–10000 (usa `TRUST_PROXY`)                                                                                                                                                        |
| `ANALYTICS_RELAY_MAX_BODY_BYTES`                                        | `4096`                          | 256–65536                                                                                                                                                                                             |

### Grupos de funcionalidades (documentados en sus propios documentos)

Cada funcionalidad posterior está **desactivada por defecto** y se valida al arrancar cuando se activa (los
secretos faltantes detienen el proceso; las credenciales del proveedor reseller solo son obligatorias con
`NODE_ENV=production`). El relay de analítica tiene `true` por defecto, pero permanece inerte hasta que se
definen `POSTHOG_API_KEY` y `POSTHOG_HOST`. Los secretos van en el almacén de secretos; los documentos de
cada funcionalidad listan cada variable con su valor por defecto.

| Funcionalidad                                                                            | Interruptor / variables principales                                                                                                                                                                                                                                                                                                                                                                        | Detalles                                                                   |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| WhatsApp Cloud API                                                                       | `WHATSAPP_ENABLED`; `WHATSAPP_*` (también `WHATSAPP_GRAPH_TIMEOUT_MS`, `WHATSAPP_TEMPLATE_LANGUAGE`, `WHATSAPP_MAX_BODY_BYTES`)                                                                                                                                                                                                                                                                            | [whatsapp.es.md](whatsapp.es.md)                                           |
| Traspaso de WhatsApp a la web y agente web de ElevenLabs                                 | `PUBLIC_WEB_BASE_URL`, `HANDOFF_TTL_HOURS`, `HANDOFF_RESUME_FAILURES_PER_MINUTE`; `ELEVENLABS_ENABLED`, `ELEVENLABS_WEBHOOK_SECRET` (+ `_PREVIOUS`), `ELEVENLABS_AGENT_IDS`, `ELEVENLABS_API_KEY`, `WEB_SUBJECT_PEPPER`, `WEB_ALLOWED_ORIGINS`, `WEB_ALLOWED_ORIGIN_PATTERN`, `PUBLIC_STATUS_RATE_LIMIT_PER_MINUTE`, `TRUST_PROXY`, `VOICE_*`, `CHAT_*`                                                    | [channels/elevenlabs.es.md](channels/elevenlabs.es.md)                     |
| Cuentas de clientes / "Mi cuenta" (OTP y Google OIDC)                                    | `ACCOUNT_PORTAL_ENABLED`, `ACCOUNT_PORTAL_ORIGIN`, `AUTH_CODE_PEPPER`, `AUTH_OTP_*`, `SESSION_*`, `RESEND_API_KEY`, `AUTH_EMAIL_FROM`, `NOTICES_EMAIL_FROM`, `AUTH_GOOGLE_ENABLED`, `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `AUTH_GOOGLE_REDIRECT_URL`, `ACCOUNT_HANDOFF_TTL_MINUTES`, `ACCOUNT_AGENT_BINDING_HOURS`, `RENEWAL_REMINDERS_REQUIRE_APPROVAL`, `RENEWAL_REMINDER_WA_TEMPLATE` | [customer-accounts.es.md](customer-accounts.es.md)                         |
| Facturación SIAT por correo y Resend Inbound                                             | `INVOICING_ENABLED`, `INVOICING_PROVIDER`, `INVOICE_PROVIDER_EMAIL`, `INVOICE_PROVIDER_FROM`, `INVOICE_ISSUER_CONFIG_JSON`, `INVOICE_PRODUCT_CODES_JSON`, `INVOICE_REQUIRE_BILLING_IDENTITY`, `INVOICE_EMAIL_DIRECT_SEND`, `INVOICE_PROVIDER_*` (horario, zona horaria, feriados, SLA), `INVOICE_INBOUND_ENABLED`, `RESEND_WEBHOOK_SECRET`, `INVOICE_INBOUND_*`, `RESEND_*`                                | [siat-invoicing.es.md](siat-invoicing.es.md)                               |
| Control de saldo del proveedor reseller, liberación por finanzas, topes y tipo de cambio | `OT_RC_ENABLED`, `OT_RC_*` (credenciales, proxy, mapa de planes, tabla de costos, topes, techos, límites del tipo de cambio, token de administración de límites), `OT_BUSINESS_HOURS_*`, `OT_FINANCE_ALERT_EMAIL`, `OT_GROKBOT_FINANCE_WEBHOOK_URL` / `_SECRET`, `OT_FINANCE_RELEASE_TOKEN`, `OT_FINANCE_RELEASE_RATE_PER_MINUTE`                                                                          | [reseller-provider-balance.es.md](reseller-provider-balance.es.md) §9, §13 |
| Administración de códigos de descuento de un solo uso                                    | `OT_DISCOUNT_ADMIN_TOKEN` (token Bearer propio, ≥ 32 caracteres; sin él `/admin/discount-codes` responde 404), `OT_DISCOUNT_ADMIN_RATE_PER_MINUTE`                                                                                                                                                                                                                                                         | [runbooks/discount-codes.es.md](runbooks/discount-codes.es.md)             |
| Analítica de producto y relay de la landing                                              | `POSTHOG_*`, `ANALYTICS_*` (filas de arriba)                                                                                                                                                                                                                                                                                                                                                               | [analytics.es.md](analytics.es.md)                                         |

`INVOICE_EMAIL_DIRECT_SEND` tiene `false` por defecto en el código (la entrega de la factura espera la
aprobación del directorio); producción lo define en `true`, así la factura llega al cliente automáticamente.
Los costos reales del proveedor reseller, los topes y los ids de planes viven solo en la configuración del despliegue, nunca en
el repositorio.

Protecciones de producción (`NODE_ENV=production`): `STORAGE=postgres`, `PAYMENT_PROVIDER≠fake`,
`DEV_BOOTSTRAP_AGENTS=false`, `KB_SEED_EXAMPLES=false`, `DNS_RESOLVER=node`, y `PRICE_SOURCE=db` o
`PRICE_TABLE_FILE` definido. Los secretos van en el almacén de secretos del host, nunca en la imagen.

¹ **Sin valores por defecto de producción para hosts y cifras del negocio.** Fuera de producción estas variables
toman valores ficticios (hosts `example.com`, cifras inventadas; `NON_PRODUCTION_DEFAULTS` en
`src/config/env.ts`). En producción el arranque falla, nombrando la variable, si no está definida y su
funcionalidad está activa:

| Variable(s)                                                                                                                                                   | Obligatoria en producción cuando                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `PUBLIC_WEB_BASE_URL`                                                                                                                                         | `WHATSAPP_ENABLED`, `ELEVENLABS_ENABLED` o `ACCOUNT_PORTAL_ENABLED` |
| `WEB_ALLOWED_ORIGINS`, `WEB_ALLOWED_ORIGIN_PATTERN`, `VOICE_MONTHLY_CAP_MINUTES`                                                                              | `ELEVENLABS_ENABLED=true`                                           |
| `ANALYTICS_RELAY_ORIGINS`                                                                                                                                     | relay activo (`ANALYTICS_RELAY_ENABLED` + clave y host de PostHog)  |
| `OT_RC_BALANCE_MARGIN_PCT`, `OT_RC_MAX_ORDER_USD`, `OT_RC_MAX_DAY_USD`, `OT_RC_LIMITS_CEILING_ORDER_USD`, `OT_RC_LIMITS_CEILING_DAY_USD`, `OT_RC_LOW_BALANCE` | `OT_RC_ENABLED=true`                                                |
| `OT_RC_FX_USD_BOB_FALLBACK`                                                                                                                                   | `OT_RC_ENABLED=true` y `OT_RC_ACCOUNT_CURRENCY` ≠ `USD`             |

## 3. Base de datos

PostgreSQL con la extensión `vector` (p. ej. las imágenes `pgvector/pgvector`, o un Postgres gestionado que
ofrezca pgvector). Ejecuta las migraciones antes de arrancar una versión nueva:

```bash
node dist/cli/migrate.js        # o: pnpm migrate
```

Cada archivo `migrations/NNN_*.sql` se aplica una sola vez, en orden, en su propia transacción, y se registra
en `schema_migrations` junto con su sha256. `CREATE EXTENSION vector` puede requerir un administrador; si el rol
de migración no puede crearla, créala una vez como administrador de antemano.

**Política de migraciones (solo se agregan).** `001_init.sql` es el esquema base de la versión inicial nunca
desplegada y se cerró antes de la primera versión pública. A partir de la primera versión pública, **001 está
congelada y todo cambio de esquema debe ser un archivo de migración nuevo** (`002_…sql`, `003_…sql`, …):
nunca edites una migración que pueda haberse aplicado en algún lugar. Dos protecciones lo garantizan:

- `migrate()` guarda el sha256 de cada archivo y **se niega a ejecutarse** si un archivo ya aplicado cambió
  (`Migration NNN_… was modified after being applied`), en lugar de omitirlo en silencio.
- `migrations/checksums.json` fija el checksum de cada migración; `test/unit/migrations.test.ts` falla si se
  edita un archivo, si falta en el manifiesto o si está numerado fuera de secuencia. Agrega entradas nuevas;
  nunca cambies las existentes.

### Migración 003 (analítica): notas de despliegue

`003_analytics.sql` es **solo aditiva**: crea `conversation_insights`, `unanswered_questions` y
`analytics_emitted` más índices nuevos (`quotes.created_at`, `quotes.valid_until`, `charges.expires_at`
parcial, `leads.created_at`). No cambia ninguna columna ni fila existente, y el SQL se puede volver a ejecutar
(`IF NOT EXISTS`). La creación de índices toma un bloqueo de escritura breve sobre esas tablas (pequeñas a esta
escala); ejecuta `pnpm migrate` en un momento tranquilo y luego despliega la versión nueva. Revisa los permisos
después (el rol de ejecución necesita `SELECT, INSERT, UPDATE, DELETE` sobre las tres tablas nuevas).

Despliegue (en un host de contenedores gestionado):

1. Ejecuta la migración (un `node dist/cli/migrate.js` puntual) y despliega. Sin variables de PostHog, la
   versión se comporta exactamente como antes, más las nuevas herramientas respaldadas por la base de datos.
2. Solo cuando exista el proyecto **EU** de PostHog (con la opción del proyecto "Discard client IP data"
   activada y la grabación de sesiones desactivada), define `POSTHOG_API_KEY`,
   `POSTHOG_HOST=https://eu.i.posthog.com` y `ANALYTICS_PSEUDONYM_KEY` juntas, y vuelve a desplegar. Revisa la
   línea del log de arranque `listening … analytics: "posthog"`.
3. Para desactivarla de nuevo, elimina `POSTHOG_API_KEY` y `POSTHOG_HOST`.

### Roles sugeridos

Separa el propietario de las migraciones del rol de ejecución, y niega al rol de ejecución cualquier
modificación del libro mayor:

```sql
-- run as an administrator; replace the placeholders
CREATE ROLE oat_migrator LOGIN PASSWORD '<strong-password>';
CREATE ROLE oat_app      LOGIN PASSWORD '<strong-password>';
GRANT CREATE, USAGE ON SCHEMA public TO oat_migrator;
GRANT USAGE ON SCHEMA public TO oat_app;

-- after running migrations as oat_migrator:
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO oat_app;
REVOKE UPDATE, DELETE, TRUNCATE ON ledger_entries FROM oat_app;   -- ledger: SELECT, INSERT only
REVOKE ALL ON schema_migrations FROM oat_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO oat_app;
```

Revisa los permisos después de cada migración que agregue tablas (evita un `ALTER DEFAULT PRIVILEGES` general
que volvería a conceder modificaciones sobre nuevas tablas tipo libro mayor). Los triggers del libro mayor
además rechazan `UPDATE`, `DELETE` y `TRUNCATE` para cualquier rol. El servicio y todas las CLIs usan
`oat_app`; solo `migrate` usa `oat_migrator`.

### Precios

Con `PRICE_SOURCE=db`, carga y activa una tabla de precios validada (una sola versión activa a la vez):

```bash
pnpm board load-prices /secure/path/prices.json     # or node dist/cli/board.js load-prices …
```

La tabla activa se guarda en caché 60 s por proceso.

## 4. Trabajo de sincronización de la base de conocimiento

Monta el corpus privado (nunca incluido en la imagen; `kb/private/` está en git-ignore) y ejecuta:

```bash
node dist/cli/kb-sync.js --dir /app/kb/private --source private --dry-run
node dist/cli/kb-sync.js --dir /app/kb/private --source private
```

Código de salida 2 = se rechazó algún documento; no se retiró nada. Consulta
[knowledge-base.es.md](knowledge-base.es.md). Las cotizaciones fallan de forma cerrada hasta que se publiquen
las políticas obligatorias.

## 5. Purga de privacidad (programada)

Ejecútala a diario con el programador del host:

```bash
node dist/cli/privacy-purge.js            # add --dry-run to preview the count
```

La purga también aplica `RETENTION_DAYS` a `conversation_insights` y `unanswered_questions`, y conserva
`analytics_emitted` 90 días (consulta [analytics.es.md](analytics.es.md)).

### Trabajos programados de funcionalidades posteriores

- `pnpm rc:sla-check` (`node dist/cli/rc-sla-check.js`): disparador externo opcional del barrido y la revisión
  de SLA del proveedor reseller; el servidor ya lo ejecuta cada 5 minutos mientras el control está activo. Necesita
  Postgres, `OT_RC_ENABLED=true` y el entorno completo del despliegue (envía alertas de finanzas y avisos a
  clientes).
- `pnpm rc:workspace-setup` (`node dist/cli/rc-workspace-setup.js`) cada 15 minutos (`*/15 * * * *`) con
  `OT_RC_ADMIN_SETUP_ENABLED=true`: reintentos de la cuenta de administrador de Google Workspace, avisos de cuenta
  creada y revisión de DNS ([workspace-admin-setup.es.md](workspace-admin-setup.es.md)).
- `pnpm board renewal-reminders` a diario, si se usan los recordatorios de renovación
  ([customer-accounts.es.md](customer-accounts.es.md)).
- El worker de facturación se ejecuta en el mismo proceso (`INVOICE_WORKER_INTERVAL_SECONDS`);
  `pnpm board invoice-run` fuerza una pasada ([siat-invoicing.es.md](siat-invoicing.es.md)).

## 6. CLI del directorio

Genera la credencial del directorio (board) una vez; deja el token con el operador o los operadores y pon solo
su hash en la configuración del despliegue:

```bash
TOKEN="$(openssl rand -base64 32)"
printf %s "$TOKEN" | sha256sum            # → BOARD_TOKEN_SHA256 (64 hex chars)
```

Ejecuta los comandos en un contenedor puntual con el entorno del despliegue más el token del operador:

```bash
BOARD_TOKEN="$TOKEN" BOARD_ACTOR=<operator-label> node dist/cli/board.js list-tasks
BOARD_TOKEN="$TOKEN" node dist/cli/board.js create-agent elevenlabs-web web_attention --token-env ELEVENLABS_MCP_TOKEN
```

`create-agent` imprime el token del agente una sola vez; guárdalo de inmediato en el almacén de secretos del
runtime del agente.

Para no mostrar el token en absoluto, genéralo donde el runtime del agente guarda sus secretos y regístralo por
referencia:
`BOARD_TOKEN="$TOKEN" OT_MCP_TOKEN_QA=<token from the secret store> node dist/cli/board.js create-agent web-qa qa --token-env OT_MCP_TOKEN_QA`.
Solo se almacena el hash, el comando es idempotente para el mismo token y rol, y el token nunca se imprime.

## 7. Exposición de red

| Ruta                                     | Exposición                                                                                                                                                                                                                                         |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /mcp`                              | para los runtimes de agentes / clientes de canal (HTTPS, token bearer)                                                                                                                                                                             |
| `POST <WEBHOOK_PATH>`                    | HTTPS público, para el proveedor de pagos (firma verificada)                                                                                                                                                                                       |
| `GET /healthz`                           | para el verificador de salud del host; devuelve `{"ok":true}` (solo liveness, sin revisar la base de datos)                                                                                                                                        |
| `GET+POST <WHATSAPP_WEBHOOK_PATH>`       | HTTPS público para Meta, solo con `WHATSAPP_ENABLED=true` (firma verificada)                                                                                                                                                                       |
| `POST /webhooks/elevenlabs/post-call`    | HTTPS público para ElevenLabs, solo con `ELEVENLABS_ENABLED=true` (verificado con HMAC)                                                                                                                                                            |
| `GET /public/web-agent/status`           | público, para el widget del sitio web, solo con `ELEVENLABS_ENABLED=true` (lista de orígenes permitidos CORS, límite de frecuencia por IP; define `TRUST_PROXY=true` detrás de un proxy que defina `X-Forwarded-For`)                              |
| `POST /public/analytics/event`           | público, para la landing, solo cuando el relay de analítica está activo (lista de orígenes permitidos, límite de frecuencia por IP): [analytics.es.md](analytics.es.md)                                                                            |
| `POST /webhooks/email/resend`            | HTTPS público para Resend Inbound, solo con `INVOICE_INBOUND_ENABLED=true` (que requiere `INVOICING_PROVIDER=email`/`mock`, `RESEND_WEBHOOK_SECRET` y `RESEND_API_KEY`; firma Svix verificada): [siat-invoicing.es.md](siat-invoicing.es.md)       |
| `GET+POST /cuenta…`                      | portal "Mi cuenta", solo con `ACCOUNT_PORTAL_ENABLED=true`; `/` del origen del portal redirige a `/cuenta`: [customer-accounts.es.md](customer-accounts.es.md)                                                                                     |
| `POST /admin/rc/release-pending`         | solo el agente de finanzas, con `OT_RC_ENABLED=true` y `OT_FINANCE_RELEASE_TOKEN` (si no, 404): [reseller-provider-balance.es.md](reseller-provider-balance.es.md)                                                                                 |
| `GET+POST /admin/rc/limits`, `…/fx-rate` | solo el agente CEO, con `OT_RC_ENABLED=true` y `OT_RC_LIMITS_ADMIN_TOKEN` (si no, 404); `fx-rate` responde 404 cuando la moneda de la cuenta del proveedor reseller es USD: [reseller-provider-balance.es.md](reseller-provider-balance.es.md) §13 |

Todo lo demás devuelve 404. Termina TLS en el host o en un proxy inverso; registra la URL del webhook como
`https://<your-public-host>/webhooks/payments/kaia-pay` (consulta `pnpm board kaia-pay-webhook-help` y
[payments-kaia-pay.es.md](payments-kaia-pay.es.md)). El proceso maneja `SIGTERM` de forma ordenada (10 s).

## 8. Notas de escalado

- El endpoint MCP no tiene estado; cualquier réplica puede atender cualquier solicitud.
- El **limitador de frecuencia está en el proceso**: con N réplicas, el límite efectivo por agente es N ×
  `RATE_LIMIT_PER_MINUTE` (igual para `HANDOFF_RESUME_FAILURES_PER_MINUTE` y
  `PUBLIC_STATUS_RATE_LIMIT_PER_MINUTE`). Pon un limitador compartido delante si eso importa.
- El **worker de eventos de pago está en el proceso**. La tabla `payment_events` es la cola duradera: los
  eventos se persisten antes de devolver `200` y se procesan al llegar y cada 30 s, así que nada se pierde al
  reiniciar. Cada evento se reclama dentro de su transacción de procesamiento con
  `SELECT … FOR UPDATE SKIP LOCKED`, así que varias réplicas pueden procesar en paralelo sin procesar el mismo
  evento dos veces; los índices únicos del libro mayor además evitan el doble registro.
- Las cachés de límites del proveedor y de la tabla de precios son por proceso.

## 9. Condición de despliegue (sandbox e2e)

Antes de desplegar un commit: `pnpm e2e` (contratos T1 + sandbox T2 parecido a producción, sin secretos) está
en verde para ese commit exacto — el `gitSha` del informe es el sha desplegado y `dirty` es `false`; los
fallos esperados solo se aceptan con su marca de bug conocido, y un acierto inesperado obliga a quitar antes la
marca. Si cambia un prompt de agente (prompts del orquestador o del agente web), además debe haber una corrida
T3 (`pnpm e2e:conversation`) en verde en los últimos 7 días con el hash del prompt desplegado. Ver
[testing/e2e-runbook.es.md](testing/e2e-runbook.es.md).
