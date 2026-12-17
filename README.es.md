<p align="center">
  <img src="docs/assets/readme-banner.png" alt="oliveratech-platform — Un pequeño negocio operado por agentes de IA, con un directorio humano" width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img alt="Licencia: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <a href="https://github.com/carlos-olivera/oliveratech-platform/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/carlos-olivera/oliveratech-platform/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/carlos-olivera/oliveratech-platform/stargazers"><img alt="Estrellas en GitHub" src="https://img.shields.io/github/stars/carlos-olivera/oliveratech-platform?style=flat"></a>
  <a href="https://github.com/carlos-olivera/oliveratech-platform/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22"><img alt="Issues para empezar" src="https://img.shields.io/github/issues/carlos-olivera/oliveratech-platform/good%20first%20issue"></a>
  <a href="https://x.com/carlos_olivera"><img alt="X: @carlos_olivera" src="https://img.shields.io/badge/X-@carlos__olivera-000000?logo=x&logoColor=white"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>Español</strong>
</p>

# oliveratech-platform

**El núcleo de comercio agéntico de código abierto de Olivera Tech**: un CRM en PostgreSQL, un servidor MCP
que es la _única_ interfaz operativa para agentes de IA, una ruta del dinero determinista y una base de
conocimiento versionada. Los agentes de IA (atención, atención web, ventas, soporte, marketing, supervisor
financiero, CEO, QA) se conectan por MCP con una identidad y una lista cerrada de herramientas por rol; las
personas del **directorio** aprueban lo que requiere criterio.

> 🤝 **Repo hermano:** los agentes (orquestador con OpenAI Agents SDK, una identidad MCP por rol, aprobaciones
> humanas) están en [oliveratech-agents](https://github.com/carlos-olivera/oliveratech-agents).

## Por qué es diferente

|                                                                                                             🧮 Ruta del dinero determinista                                                                                                             |                                                                                                   🔌 MCP como única interfaz                                                                                                    |                                                                                               📚 Base de conocimiento versionada                                                                                               |                                                                                                                                    🧑‍⚖️ Aprobación humana con registro de decisiones                                                                                                                                    |
| :-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: | :-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: |
| Los precios, el tipo de cambio, los montos de cotización, los vencimientos, el estado pagado/activo y el libro mayor los calcula y escribe **código**, nunca un modelo de lenguaje. Ninguna herramienta MCP acepta montos, precios, monedas ni estados. | Cada agente y canal (WhatsApp, chat web, voz web) es un **cliente MCP**. Los roles funcionan con denegación por defecto, cada agente tiene su token y las capacidades de dinero y aprobación están prohibidas para los agentes. | Políticas, preguntas frecuentes, guiones y fichas de producto tienen versión, fecha de vigencia, hash de contenido y citas, así que cada respuesta se puede rastrear hasta su fuente. La KB nunca contiene precios ni estados. | Los mensajes salientes sin consentimiento, las excepciones, los reembolsos y los asuntos legales esperan al **directorio**. Cada llamada a una herramienta queda en el registro de auditoría (sin argumentos ni resultados), y los cambios de topes y tipo de cambio en una auditoría administrativa de solo anexado. |

## Arquitectura

```mermaid
flowchart LR
  subgraph Channels[MCP clients]
    WA[WhatsApp bridge]
    WC[Web chat]
    EL[ElevenLabs web agent]
  end
  subgraph Core[oliveratech-platform]
    MCP[POST /mcp<br/>roles + strict schemas]
    APP[application services]
    DOM[domain rules]
    WH[POST webhook paths<br/>HMAC verify + dedupe]
    W[in-process workers<br/>payment events, invoicing, reseller provider sweep]
    PORTAL["/cuenta portal<br/>OTP + Google OIDC"]
    ADMIN["/admin/rc/*<br/>finance release, caps, FX"]
  end
  PG[(PostgreSQL + pgvector)]
  KP[Kaia Pay REST]
  RS[Resend<br/>e-mail + Inbound]
  INV[Invoicing provider<br/>by e-mail]
  PROV[Reseller provider API<br/>via forward proxy]
  BOARD[board + rc CLIs - humans]

  WA & WC & EL --> MCP --> APP --> DOM
  APP --> PG
  APP --> KP
  APP --> PROV
  APP -- OTP, notices, invoice requests --> RS --> INV
  INV -- PDF reply --> RS -- signed inbound events --> WH
  KP -- signed events --> WH --> PG
  W --> APP
  PORTAL --> APP
  ADMIN --> APP
  BOARD --> APP
```

Detalle completo: [ARCHITECTURE.es.md](ARCHITECTURE.es.md).

## Míralo en acción

<table>
  <tr>
    <td align="center"><img src="docs/assets/web-chat-quote.png" alt="Chat web: el asistente revisa el dominio del cliente, cotiza 5 usuarios Standard por 12 meses, registra las condiciones aceptadas y los datos de facturación, y muestra un QR de pago sandbox" width="100%"><br><sub>Cotización en el chat web: elegibilidad, cotización, condiciones, QR sandbox</sub></td>
    <td align="center"><img src="docs/assets/whatsapp-conversation.png" alt="Maqueta de chat genérica de una conversación de WhatsApp con las plantillas de mensajes de la plataforma: resumen de cotización, enlace al QR de pago, pago confirmado y detalle del pedido" width="100%"><br><sub>Conversación de WhatsApp (maqueta hecha con las plantillas reales)</sub></td>
    <td align="center"><img src="docs/assets/board-decision-log.png" alt="Registro de decisiones del directorio con tareas de ejemplo propuestas por agentes, cada una aprobada o rechazada por una persona del directorio" width="100%"><br><sub>Registro de decisiones del directorio: los agentes proponen, una persona decide</sub></td>
  </tr>
</table>

<p align="center">
  <img src="docs/assets/web-chat-quote.gif" alt="Recorrido animado del chat web cotizando a un cliente, desde el primer mensaje hasta el QR de pago sandbox" width="80%"><br>
  <sub><i>Hecho con una ejecución local y datos de prueba ficticios: precios de ejemplo, empresa ficticia «Demo SRL», pago sandbox (sin cobro real).</i></sub>
</p>

## Inicio rápido

Requisitos: Node.js ≥ 20.19 y pnpm (ver `packageManager` en `package.json`).

```bash
pnpm install
cp .env.example .env
KB_SEED_EXAMPLES=true DEV_BOOTSTRAP_AGENTS=true DNS_RESOLVER=offline pnpm dev
```

Así se inicia la plataforma con almacenamiento en memoria, la KB de ejemplo y un token de desarrollo por rol
(impresos en stderr). Luego llama al endpoint MCP:

```bash
curl -s http://localhost:8080/mcp \
  -H "Authorization: Bearer <dev-token-from-stderr>" \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Con PostgreSQL (se requiere la extensión `pgvector`), define `STORAGE=postgres` y `DATABASE_URL` y ejecuta
`pnpm migrate`. La imagen de contenedor para producción se construye con `docker build -t oliveratech-platform .`;
ver [docs/deployment.es.md](docs/deployment.es.md).

## Contribuye

Recibimos con gusto issues y pull requests. Consulta [CONTRIBUTING.es.md](CONTRIBUTING.es.md) y el
[Código de conducta](CODE_OF_CONDUCT.es.md).

- 🌱 **Issues para empezar:** [ver la lista](https://github.com/carlos-olivera/oliveratech-platform/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22)
- 💬 **Discussions:** [únete a la conversación](https://github.com/carlos-olivera/oliveratech-platform/discussions)
- 📣 **Cuéntanos qué aportaste:** [comenta en el issue fijado #23](https://github.com/carlos-olivera/oliveratech-platform/issues/23)

<p align="center">
  <a href="https://github.com/carlos-olivera/oliveratech-platform/graphs/contributors"><img src="https://contrib.rocks/image?repo=carlos-olivera/oliveratech-platform" alt="Colaboradores"></a>
</p>

---

## Qué es y por qué

`oliveratech-platform` es **el corazón agéntico** de un pequeño negocio que revende productos digitales
(asientos de suites de productividad, tarjetas virtuales, recargas, suscripciones de software). Reúne:

- **CRM en PostgreSQL**: leads, consentimientos, hilos e interacciones, seguimientos, casos de soporte,
  pedidos, cotizaciones, cobros, tareas del directorio y bandeja de salida (outbox).
- **Servidor MCP como ÚNICA interfaz operativa para agentes de IA**. Cada agente (`attention`, `web_attention`, `sales`,
  `support`, `marketing`, `finance_supervisor`, `ceo`, `qa`, más el puente de canal no-LLM `channel_gateway`) tiene su propia identidad y una lista
  cerrada de herramientas. Los canales (WhatsApp, chat web, agente de voz web de ElevenLabs) son
  **clientes MCP**: no tienen lógica de negocio propia.
- **Ruta del dinero determinista**: precios, tipo de cambio, margen de seguridad (buffer), montos de
  cotización, vencimientos, estado pagado/activo y libro mayor los calcula y escribe **código**, nunca
  un modelo de lenguaje. Ninguna herramienta MCP acepta montos, precios, monedas ni estados.
- **Base de conocimiento (KB) versionada**: políticas, FAQ, guiones y fichas de producto con versión,
  vigencia (`as_of`), hash de contenido y citas. La KB **nunca** contiene precios ni estados.

Los humanos (el **directorio** / _board_) sólo intervienen para lo que requiere criterio humano:
aprobar gasto, excepciones y nuevas condiciones, mensajes salientes sin consentimiento, reembolsos y
asuntos legales. Lo hacen mediante la **CLI del directorio** (`pnpm board …`), que no es accesible por MCP.

## Notas de desarrollo

- Servidor MCP por stdio para un solo rol (memoria, proveedor falso, KB de ejemplo): `MCP_DEV_ROLE=sales pnpm dev:stdio`.
- Con PostgreSQL (requiere la extensión `pgvector`):

```bash
export STORAGE=postgres DATABASE_URL=postgres://<user>:<password>@localhost:5432/<db>
pnpm migrate
```

- Con `DNS_RESOLVER=offline` sólo "existen" los dominios bajo los TLD reservados `.test` y `.example`
  (p. ej. `mi-empresa.test`), así que `workspace` se puede cotizar sin red; cualquier otro dominio
  responde `domain_not_resolvable`. Usa `DNS_RESOLVER=node` para dominios reales (obligatorio en producción).
- `PAYMENT_PROVIDER=fake` (por defecto) nunca mueve dinero. Un pedido sólo pasa a `paid` con un webhook
  firmado y verificado, así que para simularlo localmente define `KAIA_PAY_WEBHOOK_SECRET` con un valor de
  prueba y envía un evento firmado (ver [docs/payments-kaia-pay.es.md](docs/payments-kaia-pay.es.md)).
- Los comandos `pnpm board …`, `pnpm kb:sync` (sin `--dry-run`) y `pnpm privacy:purge` requieren
  `STORAGE=postgres`.

## Configuración

Toda la configuración se lee de variables de entorno y se valida al arrancar (`src/config/env.ts`); un
valor inválido detiene el proceso (los mensajes de error nombran variables, nunca valores). La lista completa
con comentarios está en `.env.example`. Resumen:

| Grupo                               | Variables principales                                                                                                                                                                                                                                                                              | Notas                                                                                                                                                                                |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Servidor                            | `NODE_ENV`, `HOST`, `PORT`, `LOG_LEVEL`                                                                                                                                                                                                                                                            | `PORT` por defecto 8080                                                                                                                                                              |
| Almacenamiento                      | `STORAGE` (`memory`\|`postgres`), `DATABASE_URL`, `DATABASE_SSL`                                                                                                                                                                                                                                   | producción exige `postgres`                                                                                                                                                          |
| Autenticación MCP                   | `AUTH_MODE` (`token`\|`jwt`), `JWT_ISSUER`, `JWT_AUDIENCE`, `JWT_JWKS_URL`, `JWT_ROLE_CLAIM`, `DEV_BOOTSTRAP_AGENTS`                                                                                                                                                                               | `DEV_BOOTSTRAP_AGENTS` prohibido en producción                                                                                                                                       |
| Pagos                               | `PAYMENT_PROVIDER` (`fake`\|`kaia-pay`), `KAIA_PAY_BASE_URL`, `KAIA_PAY_API_KEY`, `KAIA_PAY_WEBHOOK_SECRET`, `KAIA_PAY_WEBHOOK_SECRET_PREVIOUS`, `KAIA_PAY_WEBHOOK_TOLERANCE_SECONDS`, `KAIA_PAY_QR_DURATION_MINUTES`, `KAIA_PAY_MERCHANT_DISPLAY_NAME`, `KAIA_PAY_MCP_URL`, `WEBHOOK_PATH`        | `fake` prohibido en producción                                                                                                                                                       |
| Precios                             | `PRICE_SOURCE` (`file`\|`db`), `PRICE_TABLE_FILE`                                                                                                                                                                                                                                                  | producción exige `db` o un archivo explícito                                                                                                                                         |
| Reglas                              | `QUOTE_VALIDITY_HOURS`, `CAP_MAX_QUANTITY`, `CAP_MAX_AMOUNT_MINOR`, `REPLY_WINDOW_HOURS`, `PROVIDER_LIMITS_CACHE_SECONDS`, `RETENTION_DAYS`, `DEFAULT_LOCALE`                                                                                                                                      | montos en unidades menores                                                                                                                                                           |
| Límites                             | `RATE_LIMIT_PER_MINUTE`, `MCP_MAX_BODY_BYTES`, `WEBHOOK_MAX_BODY_BYTES`                                                                                                                                                                                                                            | por agente / por petición                                                                                                                                                            |
| KB                                  | `KB_MIN_CONFIDENCE`, `KB_REQUIRED_POLICY_KEYS`, `KB_SEED_EXAMPLES`, `EMBEDDINGS_PROVIDER`, `EMBEDDINGS_BASE_URL`, `EMBEDDINGS_API_KEY`, `EMBEDDINGS_MODEL`, `EMBEDDINGS_DIM`                                                                                                                       | con Postgres `EMBEDDINGS_DIM` debe ser 256; `KB_MIN_CONFIDENCE` (0.30 por defecto) está ajustado al embedder local por hashing — reajústalo al usar un modelo de embeddings real     |
| Productos                           | `DNS_RESOLVER` (`node`\|`offline`), `WORKSPACE_EXISTING_TENANT_MX_SUFFIXES`                                                                                                                                                                                                                        |                                                                                                                                                                                      |
| WhatsApp                            | `WHATSAPP_ENABLED`, `WHATSAPP_WEBHOOK_PATH`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_WABA_ID`, `WHATSAPP_GRAPH_VERSION`, `WHATSAPP_FREE_SERVICE_MONTHLY`, `WHATSAPP_FREE_SERVICE_WARN_AT`, `WHATSAPP_CONTACT_CODE_TEMPLATE` | desactivado por defecto; activado exige todos los secretos. Ver [docs/whatsapp.es.md](docs/whatsapp.es.md)                                                                           |
| Handoff y agente web ElevenLabs     | `PUBLIC_WEB_BASE_URL`, `HANDOFF_TTL_HOURS`, `ELEVENLABS_ENABLED`, `ELEVENLABS_WEBHOOK_SECRET`, `ELEVENLABS_AGENT_IDS`, `ELEVENLABS_API_KEY`, `WEB_SUBJECT_PEPPER`, `WEB_ALLOWED_ORIGINS`, `TRUST_PROXY`, `VOICE_*`, `CHAT_*`                                                                       | desactivado por defecto. Ver [docs/channels/elevenlabs.es.md](docs/channels/elevenlabs.es.md)                                                                                        |
| Cuentas de clientes / "Mi cuenta"   | `ACCOUNT_PORTAL_ENABLED`, `ACCOUNT_PORTAL_ORIGIN`, `AUTH_CODE_PEPPER`, `AUTH_OTP_*`, `SESSION_*`, `RESEND_API_KEY`, `AUTH_EMAIL_FROM`, `NOTICES_EMAIL_FROM`, `AUTH_GOOGLE_ENABLED`, `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `AUTH_GOOGLE_REDIRECT_URL`, `ACCOUNT_*`, `RENEWAL_*`   | desactivado por defecto; código OTP por correo e inicio de sesión con Google opcional. Ver [docs/customer-accounts.es.md](docs/customer-accounts.es.md)                              |
| Facturación SIAT (correo / Resend)  | `INVOICING_ENABLED`, `INVOICING_PROVIDER`, `INVOICE_PROVIDER_EMAIL`, `INVOICE_PROVIDER_FROM`, `INVOICE_ISSUER_CONFIG_JSON`, `INVOICE_REQUIRE_BILLING_IDENTITY`, `INVOICE_EMAIL_DIRECT_SEND`, `INVOICE_INBOUND_ENABLED`, `RESEND_WEBHOOK_SECRET`, `INVOICE_PROVIDER_*`, `INVOICE_INBOUND_*`         | desactivada por defecto; `INVOICE_EMAIL_DIRECT_SEND` es `false` en el código y `true` en producción (entrega automática). Ver [docs/siat-invoicing.es.md](docs/siat-invoicing.es.md) |
| Saldo del proveedor reseller        | `OT_RC_ENABLED`, `OT_RC_*`, `OT_BUSINESS_HOURS_*`, `OT_FINANCE_ALERT_EMAIL`, `OT_GROKBOT_FINANCE_WEBHOOK_URL`, `OT_GROKBOT_FINANCE_WEBHOOK_SECRET`, `OT_FINANCE_RELEASE_TOKEN`                                                                                                                     | inerte por defecto; costos, topes e ids reales sólo en la configuración del despliegue. Ver [docs/reseller-provider-balance.es.md](docs/reseller-provider-balance.es.md)             |
| Códigos de descuento de un solo uso | `OT_DISCOUNT_ADMIN_TOKEN`, `OT_DISCOUNT_ADMIN_RATE_PER_MINUTE`                                                                                                                                                                                                                                     | Endpoint de administración `/admin/discount-codes` (token propio; sin él, 404); ver [docs/runbooks/discount-codes.es.md](docs/runbooks/discount-codes.es.md)                         |
| Analítica                           | `POSTHOG_API_KEY`, `POSTHOG_HOST`, `ANALYTICS_PSEUDONYM_KEY`, `ANALYTICS_SWEEP_SECONDS`, `ANALYTICS_RELAY_*`                                                                                                                                                                                       | opcional (PostHog UE). Ver [docs/analytics.es.md](docs/analytics.es.md)                                                                                                              |
| CLI del directorio                  | `BOARD_TOKEN`, `BOARD_TOKEN_SHA256`, `BOARD_ACTOR`                                                                                                                                                                                                                                                 | sólo para `pnpm board`                                                                                                                                                               |

Tabla completa y reglas de arranque: [docs/deployment.es.md](docs/deployment.es.md).

## Estado del proveedor de pagos

Kaia Pay es un proveedor de pagos en **beta solo por invitación**. Su adaptador sigue un contrato REST **provisional (2026-12-01)**, transmitido por el
agente del proveedor y aún no verificado contra el servidor real (marcado `TODO-sync-with-kaia-pay` en el
código). `PAYMENT_PROVIDER=fake` es el valor por defecto para desarrollo y pruebas y se rechaza en
producción. Ver [docs/payments-kaia-pay.es.md](docs/payments-kaia-pay.es.md).

## Pruebas

```bash
pnpm test          # unitarias + integración
pnpm test:unit
pnpm test:integration
pnpm lint          # eslint + prettier --check
pnpm typecheck
```

Las pruebas de integración sólo se ejecutan cuando `DATABASE_URL` apunta a un PostgreSQL con
`pgvector`, por ejemplo:

```bash
docker run --rm -d -p 5432:5432 -e POSTGRES_PASSWORD=dev pgvector/pgvector:pg17
DATABASE_URL=postgres://postgres:dev@localhost:5432/postgres pnpm test
```

## Herramientas MCP

Denegación por defecto: una herramienta no asignada a un rol no aparece en la lista ni puede invocarse, y el
ejecutor vuelve a verificar la autorización en cada llamada. Todos los esquemas de entrada son estrictos (se
rechazan las claves desconocidas). Fuente de verdad: `src/mcp/tools.ts` y `src/mcp/roles.ts`.

| Herramienta                     | Roles                                                                 | Solo lectura |
| ------------------------------- | --------------------------------------------------------------------- | ------------ |
| `get_lead`                      | attention, web_attention, sales, support, marketing                   | sí           |
| `upsert_lead`                   | attention, web_attention, sales, marketing, channel_gateway           | no           |
| `record_consent`                | attention, web_attention, sales, marketing, channel_gateway¹          | no           |
| `move_lead_stage`               | sales                                                                 | no           |
| `log_interaction`               | attention, web_attention, sales, support, marketing, channel_gateway¹ | no           |
| `schedule_follow_up`            | attention, web_attention, sales, support                              | no           |
| `search_knowledge`              | attention, web_attention, sales, support, marketing, ceo, qa          | sí           |
| `get_policy`                    | attention, web_attention, sales, support, marketing, ceo, qa          | sí           |
| `get_prices`                    | attention, web_attention, sales, support, marketing, ceo, qa          | sí           |
| `check_eligibility`             | attention, web_attention, sales                                       | sí           |
| `create_quote`                  | sales, web_attention                                                  | no           |
| `get_quote`                     | sales, web_attention, finance_supervisor, ceo, qa                     | sí           |
| `accept_quote_terms`            | sales, web_attention                                                  | no           |
| `accept_activation_notice`      | sales, web_attention⁴                                                 | no           |
| `get_billing_details`           | attention, web_attention, sales                                       | sí           |
| `set_billing_details`           | attention, web_attention, sales                                       | no           |
| `send_contact_code`             | attention, web_attention, sales⁶                                      | no           |
| `verify_contact_code`           | attention, web_attention, sales⁶                                      | no           |
| `issue_charge`                  | sales, web_attention                                                  | no           |
| `get_order_status`              | attention, web_attention, sales, support, finance_supervisor, ceo, qa | sí           |
| `get_order`                     | support, finance_supervisor, ceo                                      | sí           |
| `confirm_provisioning_data`     | sales, support, web_attention                                         | no           |
| `open_case`                     | attention, web_attention, support                                     | no           |
| `update_case`                   | support (not `resolved` for billing/refund/legal)                     | no           |
| `escalate_to_human`             | attention, web_attention, sales, support, finance_supervisor, ceo     | no           |
| `send_message`                  | attention, web_attention, sales, support, marketing                   | no           |
| `list_pending_conversations`    | attention                                                             | sí           |
| `read_conversation`             | attention                                                             | sí           |
| `mark_conversation_handled`     | attention                                                             | no           |
| `create_handoff_link`           | attention, sales, support                                             | no           |
| `resume_handoff`                | attention, web_attention³                                             | no           |
| `get_customer_account`          | web_attention⁵                                                        | sí           |
| `list_subscriptions`            | web_attention⁵                                                        | sí           |
| `request_renewal_quote`         | web_attention⁵                                                        | no           |
| `request_account_change`        | web_attention⁵                                                        | no           |
| `get_ledger_summary`            | finance_supervisor, ceo                                               | sí           |
| `get_settlement_info`           | finance_supervisor                                                    | sí           |
| `get_wholesaler_reconciliation` | finance_supervisor, ceo                                               | sí           |
| `list_board_tasks`              | finance_supervisor, ceo                                               | sí           |
| `get_funnel_stats`              | ceo, finance_supervisor, marketing²                                   | sí           |
| `list_abandoned_quotes`         | ceo, finance_supervisor, sales                                        | sí           |
| `list_unanswered_questions`     | ceo, marketing, support, qa                                           | sí           |
| `get_conversation_stats`        | ceo, marketing, support, qa                                           | sí           |
| `get_channel_usage`             | ceo, finance_supervisor, qa                                           | sí           |
| `record_conversation_outcome`   | attention, web_attention, sales, support                              | no           |
| `report_unanswered_question`    | attention, web_attention, sales, support                              | no           |

¹ `channel_gateway` no es un agente LLM: es el puente de canal determinista (p. ej., el receptor de webhooks de
WhatsApp o del chat web). Solo los mensajes entrantes que registra son `verified`; solo los mensajes entrantes
verificados abren hilos o ventanas de respuesta del cliente (necesarios para respuestas `auto`) y sirven como
evidencia de los consentimientos que registran los agentes LLM. El texto entrante que registra un agente LLM se
guarda como nota, pero no habilita nada.

² Los ingresos por moneda solo se incluyen para `finance_supervisor` y `ceo`. Herramientas de analítica, brechas
de la KB y exportación opcional a PostHog: [docs/analytics.es.md](docs/analytics.es.md).

³ `web_attention` es el agente web de ElevenLabs (chat + voz): `attention` sin la cola de trabajo de WhatsApp,
más `resume_handoff` para canjear enlaces de continuidad WhatsApp → web de un solo uso. Conversaciones web,
límites y webhook posterior a la llamada: [docs/channels/elevenlabs.es.md](docs/channels/elevenlabs.es.md).

⁴ Solo para una cotización de `workspace` con `fulfillment_mode=pending_balance` (compuerta de saldo del
proveedor reseller): registra la aceptación explícita del cliente del aviso de activación; hasta entonces
`issue_charge` se niega. Las herramientas de facturación registran a nombre de quién se emite la factura SIAT
(o "sin factura") antes del QR: [docs/reseller-provider-balance.es.md](docs/reseller-provider-balance.es.md),
[docs/siat-invoicing.es.md](docs/siat-invoicing.es.md).

⁵ Las herramientas de cuenta del cliente solo funcionan en una conversación web vinculada a un cliente mediante
un enlace de continuidad con alcance de cliente desde "Mi cuenta"; no reciben un id de cliente y se niegan en
cualquier otro caso: [docs/customer-accounts.es.md](docs/customer-accounts.es.md).

⁶ Verificación de contacto (regla del dueño, 14 dic 2026): todo correo se comprueba con un código de 6 dígitos antes de
usarlo — sin eso no hay cotización, contacto, correo de factura ni QR (`email_not_verified`); un celular escrito en la
web también (`phone_not_verified`; `phone_verification_unavailable` mientras no haya una plantilla de autenticación de
WhatsApp configurada); solo el número del remitente de WhatsApp se acepta tal cual. Los códigos quedan ligados al lead
y a la conversación y nunca se devuelven al agente: [ARCHITECTURE.es.md](ARCHITECTURE.es.md) §3,
[docs/threat-model.es.md](docs/threat-model.es.md) §23.

Plantillas de prompts de agentes: [docs/agents/](docs/agents/). El orquestador que ejecuta estos agentes: [oliveratech-agents](https://github.com/carlos-olivera/oliveratech-agents). Notas de canales: [docs/channels/elevenlabs.es.md](docs/channels/elevenlabs.es.md), [docs/whatsapp.es.md](docs/whatsapp.es.md).

## CLI del directorio

Todos los comandos (salvo `help` y `kaia-pay-webhook-help`) requieren `BOARD_TOKEN` (secreto del operador) cuyo
SHA-256 coincida con `BOARD_TOKEN_SHA256` (configuración del despliegue) y `STORAGE=postgres`. `BOARD_ACTOR`
identifica al actor en los registros. `pnpm board help` lista todos los comandos.

| Comando                                                                                      | Efecto                                                                                   |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `pnpm board list-tasks` / `resolve-task <taskId>`                                            | Tareas abiertas (escalamientos, facturas por emitir, revisiones)                         |
| `pnpm board resolve-case <caseId>`                                                           | Cerrar un caso de cobro/reembolso/legal (los agentes no pueden)                          |
| `pnpm board list-drafts` / `approve-draft <messageId>` / `reject-draft <messageId>`          | Borradores salientes pendientes de aprobación                                            |
| `pnpm board release-order <orderId>` / `cancel-order <orderId>`                              | Liberar a `quoted` un pedido retenido por topes o límites del proveedor, o cancelarlo    |
| `pnpm board create-agent <name> <role>` / `deactivate-agent <agentId>`                       | Identidades de agentes (el token se muestra una sola vez)                                |
| `pnpm board load-prices <file.json>`                                                         | Validar y activar una versión de la tabla de precios                                     |
| `pnpm board ledger-reverse <entryId> <reason…>`                                              | Asiento de reversión (el original nunca se modifica)                                     |
| `pnpm board export-subject <leadId>` / `erase-subject <leadId>`                              | Derechos del titular de datos                                                            |
| `pnpm board kaia-pay-webhook-help`                                                           | Cómo registra el webhook el propietario (sin llamadas de red)                            |
| `pnpm board whatsapp-usage [YYYY-MM]`                                                        | Mensajes de servicio de WhatsApp del mes (UTC) frente al cupo gratuito                   |
| `pnpm board channel-usage [YYYY-MM]`                                                         | Uso del mes (calendario de La Paz): voz/chat web, handoffs, WhatsApp, créditos y alarmas |
| `pnpm board kb-gaps [--status open]` / `kb-gap-resolve <id> --status added_to_kb\|dismissed` | Revisar las brechas de la KB y marcarlas cubiertas o descartadas (sólo humanos)          |

Comandos por área (detalle en cada documento):

- **Cuentas de clientes** ([docs/customer-accounts.es.md](docs/customer-accounts.es.md)): `renewal-reminders`,
  `accounts-sync`, `record-invoice`, `customer-set-billing`, `customer-contact-add` / `customer-contact-remove`,
  `subscription-apply-order` / `subscription-activate` / `subscription-cancel`. El borrado de un cliente
  (`erase-subject`) espera a que cada suscripción esté cancelada en el proveedor reseller.
- **Facturación SIAT** ([docs/siat-invoicing.es.md](docs/siat-invoicing.es.md)): `invoice-jobs`, `invoice-run`,
  `invoice-retry`, `invoice-resend`, `invoice-void` / `invoice-void-confirm`, `invoice-reissue`,
  `invoice-request-late`, `invoice-add-users`, `invoice-inbound` / `invoice-accept-inbound`,
  `invoice-nit-exception`, `invoice-health`, `invoice-smoke-test` / `invoice-smoke-status`.

Otras CLI: `pnpm migrate`, `pnpm kb:lint`, `pnpm kb:sync`, `pnpm privacy:purge` (ver
[docs/knowledge-base.es.md](docs/knowledge-base.es.md) y [docs/deployment.es.md](docs/deployment.es.md)) y las del
proveedor reseller ([docs/reseller-provider-balance.es.md](docs/reseller-provider-balance.es.md)): `pnpm rc:release` (liberación
de pedidos en espera de saldo; credencial del directorio), `pnpm rc:sla-check` y `pnpm rc:reconcile` (sin credencial
del directorio; requieren el entorno del despliegue con Postgres y `OT_RC_ENABLED=true`), `pnpm rc:limits` y `pnpm rc:fx` (topes y tipo de cambio, auditados; credencial del
directorio).

## Seguridad

- Ningún agente puede marcar pagos, cambiar estados, escribir el libro mayor, fijar precios, reembolsar,
  configurar webhooks, aprobar borradores, gestionar agentes ni borrar datos: estas capacidades están
  prohibidas y una prueba lo verifica.
- Sólo un webhook `charge.paid` verificado (HMAC-SHA256, tolerancia de 5 minutos, deduplicación por `evt_…`)
  puede marcar un pedido como pagado. Las capturas de pantalla nunca son prueba de pago.
- WhatsApp (Cloud API directa, [docs/whatsapp.es.md](docs/whatsapp.es.md)): webhook con firma `X-Hub-Signature-256`
  obligatoria; texto libre sólo dentro de la ventana de 24 h, fuera de ella sólo plantillas de utilidad; nunca
  marketing. Ningún contenido de WhatsApp (imagen, captura, texto) confirma un pago.
- Los registros pasan por redacción obligatoria de PII y secretos.
- Reporta vulnerabilidades sólo por _GitHub private vulnerability reporting_: ver [SECURITY.es.md](SECURITY.es.md).

Más: [SECURITY.es.md](SECURITY.es.md), [PRIVACY.es.md](PRIVACY.es.md), [docs/threat-model.es.md](docs/threat-model.es.md).

## Documentación

Disponibilidad: **ES + EN** = archivo en inglés `X.md` y su versión en español `X.es.md`.

| Documento                                                                    | Contenido                                                                                          | Idiomas                                                |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| [ARCHITECTURE.es.md](ARCHITECTURE.es.md)                                     | Arquitectura hexagonal, ruta del dinero, MCP, módulos y flujos                                     | ES + EN                                                |
| [SECURITY.es.md](SECURITY.es.md)                                             | Política de seguridad y cómo reportar vulnerabilidades                                             | ES + EN                                                |
| [PRIVACY.es.md](PRIVACY.es.md)                                               | Datos personales, retención, derechos del titular                                                  | ES + EN                                                |
| [CONTRIBUTING.es.md](CONTRIBUTING.es.md)                                     | Cómo contribuir                                                                                    | ES + EN                                                |
| [CODE_OF_CONDUCT.es.md](CODE_OF_CONDUCT.es.md)                               | Código de conducta                                                                                 | ES + EN                                                |
| [CHANGELOG.md](CHANGELOG.md)                                                 | Historial de cambios                                                                               | EN                                                     |
| [docs/deployment.es.md](docs/deployment.es.md)                               | Despliegue, variables de entorno, base de datos, exposición de red                                 | ES + EN                                                |
| [docs/products.es.md](docs/products.es.md)                                   | Plugins de tipo de producto                                                                        | ES + EN                                                |
| [docs/knowledge-base.es.md](docs/knowledge-base.es.md)                       | Formato, sincronización y reglas de la KB                                                          | ES + EN                                                |
| [docs/payments-kaia-pay.es.md](docs/payments-kaia-pay.es.md)                 | Integración con Kaia Pay (contrato provisional)                                                    | ES + EN                                                |
| [docs/whatsapp.es.md](docs/whatsapp.es.md)                                   | Canal WhatsApp Cloud API                                                                           | ES + EN                                                |
| [docs/channels/elevenlabs.es.md](docs/channels/elevenlabs.es.md)             | Agente web de ElevenLabs (chat + voz), handoff WhatsApp → web, límites                             | ES + EN                                                |
| [docs/customer-accounts.es.md](docs/customer-accounts.es.md)                 | Cuentas de clientes, portal "Mi cuenta", OTP y Google, renovaciones                                | ES + EN                                                |
| [docs/siat-invoicing.es.md](docs/siat-invoicing.es.md)                       | Facturación SIAT por correo al confirmarse el pago, Resend Inbound, "sin factura"                  | ES + EN                                                |
| [docs/reseller-provider-balance.es.md](docs/reseller-provider-balance.es.md) | Compuerta de saldo del proveedor reseller, liberación de finanzas, alertas, topes y tipo de cambio | ES + EN                                                |
| [docs/automatic-sale.es.md](docs/automatic-sale.es.md)                       | Venta automática de punta a punta, aviso de licencia activa, decisiones pendientes del dueño       | ES + EN                                                |
| [docs/runbooks/cambiar-limites-rc.md](docs/runbooks/cambiar-limites-rc.md)   | Runbook del agente CEO: tipo de cambio USD/BOB y topes del proveedor reseller                      | ES + EN ([en](docs/runbooks/cambiar-limites-rc.en.md)) |
| [docs/analytics.es.md](docs/analytics.es.md)                                 | Métricas, brechas de la KB, exportación opcional a PostHog y relay de la landing                   | ES + EN                                                |
| [docs/threat-model.es.md](docs/threat-model.es.md)                           | Modelo de amenazas y riesgos residuales                                                            | ES + EN                                                |
| [docs/agents/](docs/agents/)                                                 | Plantillas de prompts de agentes (en español, con notas en inglés para operadores)                 | ES (+ notas EN)                                        |
| [docs/reviews/](docs/reviews/)                                               | Registro histórico de revisiones independientes                                                    | EN                                                     |
| [kb/examples/](kb/examples/)                                                 | Contenido de ejemplo de la KB (no es documentación)                                                | ES / EN                                                |

---

## Licencia

MIT © 2026 Olivera Tech. Ver `LICENSE`.
