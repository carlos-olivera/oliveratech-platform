# Arquitectura

[English](ARCHITECTURE.md) · [Español](ARCHITECTURE.es.md)

Este documento describe cómo está construido `oliveratech-platform` y por qué. Refleja el código en `src/`;
cuando el código y este documento no coinciden, manda el código y este documento tiene un error.

## 1. Principios

1. **MCP es la única interfaz operativa para los agentes.** Los agentes (ventas, atención, soporte, marketing,
   supervisor de finanzas, CEO, QA) y los canales (WhatsApp, chat web, voz web de ElevenLabs) son clientes MCP.
2. **La ruta del dinero es código determinista.** Precios, tipo de cambio, márgenes de seguridad (buffers),
   montos y vencimiento de cotizaciones, cobros, estado pagado/activo y el libro mayor los calcula y escribe el
   código. Ninguna herramienta acepta montos, precios, tipo de cambio, moneda, estado de pago ni estado del pedido
   como entrada.
3. **Fallar cerrado.** Políticas faltantes, límites del proveedor ilegibles, montos que no coinciden, cobros
   desconocidos, webhooks no verificables: el sistema se detiene y escala al directorio (board) en lugar de
   adivinar.
4. **Las personas deciden las excepciones** mediante la CLI del directorio, nunca mediante MCP.
5. **La base de conocimiento explica; las herramientas declaran hechos.** Las cifras y los estados nunca viven
   en la KB.

## 2. Estructura hexagonal

```
src/
  domain/          Reglas puras, sin E/S
    order/state-machine.ts   ciclo de vida del pedido (tabla de transiciones)
    money.ts                 unidades menores enteras, tipo de cambio en micros, buffers en puntos básicos
    pricing/price-table.ts   esquema de la tabla de precios + computePrice()
    send-policy.ts           bandas de salida: auto / draft_for_approval / never
    whatsapp.ts              ventana de servicio de 24 h, clasificación de entrantes, orden de estados
    web-agent.ts             tokens de traspaso, disponibilidad de voz bajo el tope mensual, alarmas de canal,
                             mapeo del estado público del pago (solo status + dominio), límites de reanudación web
    accounts.ts              clientes, contactos, suscripciones (nunca se renuevan solas), plazos en meses de
                             La Paz, hitos de recordatorio, helpers de hash de OTP/sesión/CSRF
    time.ts                  visualización en America/La_Paz, días/meses calendario, horario laboral (voz)
    business-calendar.ts     calendario de activación del mayorista: isOpen, nextOpening, addBusinessHours
    rc-balance.ts            reglas del control del proveedor reseller: costo/margen, topes en USD, payload del webhook
                             + firma HMAC
    rc-limits.ts             topes del proveedor reseller (USD) en la BD y tipo de cambio USD→moneda de la cuenta: parseo
                             exacto, forma de la auditoría
    customer-copy.ts         textos en español para el cliente: etiquetas de estado/política, recordatorios,
                             avisos y correos del proveedor reseller
    rate-limit.ts            token bucket (por agente / por IP)
    ledger.ts                función de la cadena de hashes
    invoicing.ts             identidad de facturación SIAT (nominatividad), borrador de factura (IVA v2/v3),
                             monto en letras, ventana de anulación, estados del trabajo
    kb/                      formato de documento, fragmentación, hash de contenido, linter de precios
    products/                contrato ProductTypePlugin + registro
  ports/           Interfaces: repositorios, PaymentProvider, PaymentEventVerifier, embeddings, canales, DNS,
                   WhatsAppClient + WhatsAppWebhookVerifier, PostCallWebhookVerifier + ElevenLabsAccount,
                   EmailSender, DocumentStorage, GoogleOidcClient (accounts.ts), InvoicingProvider +
                   InboundEmailSource + EmailWebhookVerifier (invoicing.ts), AnalyticsSink (analytics.ts),
                   ResellerProviderClient, FinanceWebhookSender, LicenseActiveWhatsAppHook (reseller-provider.ts),
                   WhatsAppTemplateStatusReader (whatsapp.ts)
  application/     Casos de uso: cotización, cobro, eventos de pago, aprovisionamiento, mensajería, CRM, KB,
                   sincronización de la KB, privacidad, finanzas, directorio, pasarela de canal (WhatsApp
                   entrante) + WhatsApp saliente, analítica (métricas, vacíos de la KB, barrido de abandono),
                   traspaso de WhatsApp a la web, conversaciones web (webhook post-llamada, estado público),
                   uso de canales, cuentas de clientes (cuenta, autenticación del cliente, recordatorios de
                   renovación), facturación SIAT (identidad de facturación, worker de solicitudes de factura,
                   respuestas del proveedor, prueba de humo), control de saldo del proveedor reseller
                   (rc-balance-service, rc-release-service, rc-alerts, rc-limits-service), aviso de licencia activa
                   (license-active-notifier + hook de WhatsApp, outbox order_notices)
  adapters/        postgres/ (pg + pgvector), memory/, payments/fake-provider.ts,
                   payments/kaia-pay/{rest-provider,webhook-verifier}.ts, embeddings/, tabla de precios en
                   archivo, whatsapp/{graph-client,webhook,fake-client}.ts,
                   analytics/ (sumideros no-op y PostHog), elevenlabs/{webhook,account}.ts,
                   email/ (remitente Resend, cliente de Resend Inbound, verificador de webhooks Svix, fakes),
                   storage/ (no configurado + memoria), postgres/fiscal-documents.ts, invoicing/ (no
                   configurado, proveedor por correo, mock), google/oidc.ts, whatsapp/template-status.ts (control de
                   aprobación), reseller-provider/{http-client,fake-client,workspace-wholesaler,finance-webhook}.ts
  products/        plugin de workspace + plugins stub (virtual-card, mobile-topup, software-subscription)
  mcp/             tools.ts (catálogo), roles.ts (listas de permitidos por rol, denegar por defecto: attention,
                   web_attention, sales, support, marketing, finance_supervisor, ceo, qa, channel_gateway),
                   capabilities.ts (lista de prohibidas),
                   executor.ts (authz → rate limit → validación → handler → auditoría), auth.ts, rate-limit.ts
  http/            servidor node:http: POST /mcp, POST <WEBHOOK_PATH>, GET+POST <WHATSAPP_WEBHOOK_PATH>,
                   POST /webhooks/elevenlabs/post-call, POST /webhooks/email/resend (Resend Inbound),
                   GET /public/web-agent/status, GET /public/web-agent/payment-status,
                   POST /public/web-agent/resume, POST /public/analytics/event (relay de la landing,
                   analytics-relay.ts), GET /healthz,
                   /cuenta/* (portal "Mi cuenta", renderizado en el servidor, portal.ts + portal-views.ts;
                   GET / en el host del portal redirige a /cuenta),
                   POST /admin/rc/release-pending (liberación por finanzas, token Bearer; 404 si está
                   desactivado),
                   GET+POST /admin/discount-codes[/<id>[/disable]] (administración de códigos de descuento de un
                   solo uso, con su propio token Bearer; 404 si está desactivado),
                   GET+POST /admin/rc/limits y /admin/rc/fx-rate (administración de topes / tipo de cambio
                   del proveedor reseller, con su propio token Bearer; 404 si está desactivado)
  cli/             board, migrate, kb-sync, kb-lint, privacy-purge, stdio (MCP de desarrollo),
                   rc-release, rc-sla-check, rc-reconcile, rc-limits, rc-fx (`pnpm rc:*`)
  config/env.ts    entorno validado con zod, reglas de arranque
  observability/   logger JSON con redacción obligatoria
  app.ts           raíz de composición (conecta adaptadores a puertos según la configuración)
  main.ts          punto de entrada HTTP
migrations/        SQL de solo anexado, 001_init … 015_discount_codes (WhatsApp, analítica, traspaso/voz, cuentas de
                   clientes, identidad de facturación, facturación SIAT, control de saldo del proveedor reseller, topes/tipo de
                   cambio del proveedor reseller, avisos de pedido, contactos de la compra, configuración del administrador
                   de Workspace, motivo de traspaso de reanudación web, códigos de verificación de contacto, códigos de descuento de un solo uso), checksums.json
```

Las dependencias apuntan hacia adentro: `domain` no importa nada fuera de sí mismo; `application` depende de
`domain` y `ports`; los adaptadores implementan los puertos; `app.ts` es el único lugar que elige
implementaciones (`STORAGE`, `PAYMENT_PROVIDER`, `PRICE_SOURCE`, `EMBEDDINGS_PROVIDER`, `AUTH_MODE`,
`DNS_RESOLVER`, `INVOICING_PROVIDER`, sumidero de analítica de PostHog, `OT_RC_ENABLED`).

### Ruta de una llamada a herramienta

```mermaid
sequenceDiagram
  participant C as MCP client (agent / channel)
  participant H as http/server.ts (POST /mcp)
  participant A as mcp/auth.ts
  participant S as McpServer (per request)
  participant E as mcp/executor.ts
  participant SV as application service
  C->>H: JSON-RPC over Streamable HTTP + Bearer token
  H->>A: authenticate (token hash lookup or JWT)
  A-->>H: { agentId, role } or 401
  H->>S: build server with ONLY the role's tools (stateless)
  S->>E: execute(identity, tool, args)
  E->>E: allow-list check → rate limit → strict zod parse
  E->>SV: handler
  SV-->>E: result / DomainError
  E->>E: audit (who, tool, outcome; no args, no results)
  E-->>C: { ok, data } or { ok:false, error }
```

## 3. La ruta del dinero

```mermaid
sequenceDiagram
  autonumber
  participant AG as sales agent (MCP)
  participant Q as QuoteService
  participant KB as KbService
  participant CH as ChargeService
  participant KP as Kaia Pay REST
  participant WH as webhook endpoint
  participant PE as PaymentEventService (worker)
  participant F as FulfillmentService
  participant B as board

  AG->>Q: check_eligibility(product_type, facts)
  AG->>Q: send_contact_code(lead, correo) → el cliente escribe los 6 dígitos → verify_contact_code(lead, código)
  AG->>Q: create_quote(lead, product_type, sku, quantity, term, facts)
  Q->>Q: plugin eligibility (code) → computePrice(price table, FX micros, buffer bps)
  Q->>KB: requiredPolicyRefs (global + product) — missing policy ⇒ fail closed
  Q->>Q: ¿correo verificado en esta conversación? si no, email_not_verified (no se crea nada)
  alt quantity/amount cap exceeded or eligibility requires review
    Q->>B: order → awaiting_human + cap_review task
  else
    Q-->>AG: order quoted, quote {amount, valid_until, policies_to_disclose}
  end
  AG->>Q: accept_quote_terms(order, quote, exact policy refs)
  AG->>Q: set_billing_details(order, NIT/CI + razón social, or "sin factura") — required before the QR
  AG->>Q: set_contact_details(order, correo / celular de contacto, leídos de vuelta) — solo valores verificados, requerido antes del QR
  AG->>Q: «¿Tienes un código de descuento?» → apply_discount_code(quote, code) solo con un código que da el cliente; si no, decline_discount_code(quote)
  Q->>Q: compra exacta, reserva de un solo uso, cotización con el total fijo del código (todavía sin cobro)
  AG->>CH: issue_charge(quote_id)
  CH->>KP: GET /v1/limits (short cache) — unreadable ⇒ refuse (fail closed)
  alt over per-charge or window limit
    CH->>B: order → awaiting_human + cap_review task
  else
    CH->>KP: POST /v1/charges (Idempotency-Key derived from quote id)
    KP-->>CH: chargeId, KPY- reference, amount, amountCents, currency, expiresAt, QR
    CH->>CH: verify amount + amountCents + currency == quote, else awaiting_human
    CH-->>AG: QR passed through exactly (send with template charge_qr_link)
  end
  KP->>WH: signed event (charge.paid …)
  WH->>WH: HMAC-SHA256 over "{t}.{raw_body}", 5-min tolerance, constant time
  WH->>WH: insert payment_events (unique provider+evt_ id) → 200 fast
  WH->>PE: kick async worker
  PE->>PE: exact charge/amount/currency match
  PE->>PE: ledger payment_received (GROSS) + order → paid + invoice job (or invoice_due task if invoicing is off)
  PE->>F: advance()
  AG->>F: confirm_provisioning_data(values, read_back_values)
  F->>F: paid + confirmed ⇒ data_confirmed → provisioning → plugin provisioner
  F-->>B: active, or failed + provisioning_failure task
```

Propiedades clave, todas impuestas por el código:

| Paso                    | Regla                                                                                                                                                                                                                                                          | Dónde                                                            |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Elegibilidad            | La verifica el código antes de que exista una cotización; el esquema de hechos del plugin es estricto                                                                                                                                                          | `QuoteService.createQuote`, plugins                              |
| Precio                  | Solo de la tabla de precios activa; tipo de cambio en punto fijo (micros), buffer en puntos básicos, redondeo hacia arriba                                                                                                                                     | `domain/pricing/price-table.ts`, `domain/money.ts`               |
| Topes                   | `CAP_MAX_QUANTITY` / `CAP_MAX_AMOUNT_MINOR` ⇒ `awaiting_human` + tarea `cap_review`                                                                                                                                                                            | `QuoteService`                                                   |
| Divulgación             | Las políticas requeridas (`KB_REQUIRED_POLICY_KEYS` + `requiredPolicyKeys` del plugin) se adjuntan a la cotización; si falta alguna ⇒ `policy_not_available`                                                                                                   | `KbService.requiredPolicyRefs`                                   |
| Aceptación              | El agente debe repetir exactamente las `policies_to_disclose` de la cotización (doc id, versión, hash de contenido)                                                                                                                                            | `QuoteService.acceptTerms`                                       |
| Límites                 | Los límites del proveedor se leen antes de cada cobro (caché `PROVIDER_LIMITS_CACHE_SECONDS`); ilegibles ⇒ no hay cobro                                                                                                                                        | `ChargeService.issueCharge`                                      |
| Idempotencia            | `Idempotency-Key = "oat-q-" + sha256("charge:" + quoteId)[0..40]`; un cobro por cotización (único en la BD)                                                                                                                                                    | `chargeIdempotencyKey`                                           |
| Respuesta del proveedor | `amount`, `amountCents` y `currency` deben ser iguales a la cotización; si no, `rejected_mismatch` + escalamiento                                                                                                                                              | `ChargeService.createAtProvider`                                 |
| Pagado                  | Solo `PaymentEventService` (con un `charge.paid` verificado) puede pasar a `paid`                                                                                                                                                                              | `payment-event-service.ts`                                       |
| Libro mayor             | `payment_received` solo con el monto BRUTO; comisión/neto solo a partir de las liquidaciones                                                                                                                                                                   | ídem                                                             |
| Pago adicional          | Un pago adicional real (cobro/pedido ya pagado, pedido cancelado) → `extra_payment_received` (devolución pendiente) + caso `refund_request`                                                                                                                    | ídem                                                             |
| MX de Google            | Un dominio cuyo MX apunta a Google (no de nuestro cliente) → `google_mx_manual_review`; `create_quote` se niega, no crea nada y lo revisa una persona                                                                                                          | `QuoteService.createQuote`                                       |
| Facturación             | `issue_charge` se niega hasta que se registre NIT/CI + razón social o la elección explícita "sin factura" (entonces no hay factura)                                                                                                                            | `assertBillingReady`                                             |
| Contacto                | `issue_charge` se niega hasta que se registre el contacto (web: correo; WhatsApp: el número confirmado + correo mientras `OT_WA_REQUIRE_CONTACT_EMAIL=true`) — `datos_contacto_faltantes`                                                                      | `assertContactReady`                                             |
| Verificación            | Un correo siempre se comprueba con un código de un solo uso ligado al lead y a la conversación antes de la cotización, el contacto, un correo de factura y el QR; un celular escrito también; el número del remitente de WhatsApp se acepta tal cual           | `ContactVerificationService`, `assertContactReady`               |
| Código de descuento     | Un solo uso, compra exacta (plan, plazo, usuarios), solo antes del QR; reservado de forma atómica, usado solo por el pago verificado, liberado cuando el pedido/QR termina; la cotización cambia de monto, así QR = verificación del webhook = factura = libro | `DiscountCodeService`, `transitionOrder`, `markDiscountUsedInTx` |
| Factura                 | Pago verificado → fila en `invoice_jobs` en la misma transacción → factura SIAT emitida por el worker (o tarea `invoice_due` si está desactivada)                                                                                                              | `PaymentEventService`, `InvoiceIssuanceService`                  |
| Aprovisionamiento       | Requiere `paid` Y datos doblemente confirmados; clave de idempotencia `prov-<orderId>`; los fallos nunca se reintentan automáticamente                                                                                                                         | `FulfillmentService`                                             |

Las consultas de estado (`get_order_status` con `poll_provider=true`) son solo informativas y nunca cambian el
estado de un pedido.

## 4. Máquina de estados del pedido

Copiada de `src/domain/order/state-machine.ts`. Las transiciones ilegales lanzan una excepción.

```mermaid
stateDiagram-v2
  [*] --> draft
  draft --> quoted
  draft --> awaiting_human
  draft --> cancelled
  quoted --> charge_issued
  quoted --> expired
  quoted --> cancelled
  quoted --> awaiting_human
  charge_issued --> paid: verified charge.paid only
  charge_issued --> expired
  charge_issued --> cancelled
  charge_issued --> awaiting_human
  paid --> data_confirmed
  paid --> awaiting_human
  paid --> awaiting_balance: reseller provider gate, pending_balance sale
  data_confirmed --> provisioning
  data_confirmed --> awaiting_human
  data_confirmed --> awaiting_balance: reseller provider gate, balance re-check fails
  awaiting_balance --> provisioning: finance release
  awaiting_balance --> awaiting_human
  awaiting_balance --> cancelled: board cancel
  provisioning --> active
  provisioning --> failed
  provisioning --> awaiting_human
  failed --> awaiting_human
  awaiting_human --> quoted: board release
  awaiting_human --> cancelled: board cancel
  expired --> paid: verified late payment
  expired --> awaiting_human
  active --> [*]
  cancelled --> [*]
```

- Estados terminales: `active`, `cancelled`. "Pagado o posterior": `paid`, `data_confirmed`, `provisioning`,
  `active`, `failed`, `awaiting_balance` (failed y awaiting_balance solo son alcanzables después de un pago
  verificado). Si un pedido está pagado lo calcula `isOrderPaid` (estado pagado o posterior, o su cobro marcado
  como pagado por un webhook verificado — cubre pedidos retenidos en `awaiting_human` después del pago).
- Los pedidos de Google Workspace (con `OT_RC_ADMIN_SETUP_ENABLED`) tienen además un estado de configuración
  propio (`workspace_setups`): `admin_pending → admin_created → awaiting_domain_verification → active`, y
  `failed`. El pedido sigue `active`; lo que ve el cliente dice «en configuración» hasta que existe la cuenta de
  administrador ([docs/workspace-admin-setup.es.md](docs/workspace-admin-setup.es.md)).
- `charge.paid` se acepta solo con `status` = `paid` | `paid_late`. CUALQUIER pago verificado recibido en o
  después del `validUntil` de la cotización (con o sin indicador de tardío, con el pedido `expired` o todavía en
  `charge_issued`) se registra y se retiene de inmediato (`paid → awaiting_human`, motivo
  `late_payment_on_expired_quote` o `payment_after_quote_expired`); nunca se aprovisiona automáticamente.
- Un QR emitido se reutiliza solo mientras el pedido está en `charge_issued` y ni el QR ni la cotización han
  vencido; de lo contrario el pedido vence y se requiere una nueva cotización (la plantilla `charge_qr_link`
  también rechaza QR vencidos).
- La CLI del directorio solo puede liberar retenciones cuyos motivos sean revisiones de topes/elegibilidad o
  límites del proveedor (`quantity_cap_exceeded`, `amount_cap_exceeded`, `eligibility_requires_review`,
  `provider_per_charge_limit_exceeded`, `provider_window_limit_exceeded`) y solo mientras la cotización siga
  vigente; las demás retenciones se gestionan manualmente.

## 5. Lo que los agentes nunca pueden hacer

`src/mcp/capabilities.ts` declara etiquetas de capacidad para cada herramienta y una lista de **capacidades
prohibidas** que ninguna herramienta, para ningún rol, puede tener; un test lo verifica, junto con patrones de
nombres de herramientas prohibidos.

| Capacidad prohibida                 | Única ruta que existe                                                                           |
| ----------------------------------- | ----------------------------------------------------------------------------------------------- |
| `payment:mark_paid`                 | webhook `charge.paid` verificado → `PaymentEventService`                                        |
| `order:set_state`, `order:activate` | código de aplicación mediante la máquina de estados                                             |
| `provision:run`                     | `FulfillmentService` después del pago + confirmación                                            |
| `ledger:write`, `ledger:edit`       | worker de pagos; reversiones mediante `pnpm board ledger-reverse`                               |
| `price:write`                       | `pnpm board load-prices` / configuración del despliegue                                         |
| `refund:issue`                      | personas (los casos de reembolso se escalan automáticamente)                                    |
| `wholesaler:fund`                   | ninguna en el código (ausente a propósito)                                                      |
| `webhook:configure`                 | propietario/operaciones con la API del proveedor (`pnpm board kaia-pay-webhook-help`)           |
| `draft:approve`                     | `pnpm board approve-draft`                                                                      |
| `agent:manage`                      | `pnpm board create-agent` / `deactivate-agent`                                                  |
| `privacy:erase`                     | `pnpm board erase-subject`, `pnpm privacy:purge`                                                |
| `invoice:issue`                     | worker de facturación después de un pago verificado; reemisión con `pnpm board invoice-reissue` |
| `invoice:void`                      | `pnpm board invoice-void` (caso abierto, ventana del SIN)                                       |

Garantías adicionales a nivel de herramienta: esquemas de entrada estrictos con cadenas acotadas; el texto del
cliente se almacena como dato y nunca se interpreta; las herramientas devuelven solo cifras calculadas por el
código (`amount_minor`, `display`).

## 6. Política de envío saliente

Todo mensaje saliente pasa por `decideSend()` (`src/domain/send-policy.ts`). Todo lo que no sea explícitamente
`auto` cae en `draft_for_approval`.

| Banda                                                        | Cuándo                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `never` (bloqueado)                                          | anuncios pagados; texto que afirma _pagado_ cuando el pedido no está pagado o en un estado posterior; texto que afirma _activo_ cuando el pedido no está `active`; plantilla `payment_confirmed` en un pedido no pagado; marketing sin consentimiento de marketing; en WhatsApp: texto libre fuera de la ventana de servicio de 24 h, cualquier marketing                       |
| `draft_for_approval` (tarea del directorio `draft_approval`) | cualquier marketing; primer contacto o un hilo iniciado por la empresa sin opt-in transaccional; `transactional` sin plantilla; texto libre que contiene montos; `declares_new_condition=true`; caso de dinero/legal abierto o redacción de dinero/legal; respuesta fuera de un hilo iniciado por el cliente o después de `REPLY_WINDOW_HOURS` desde el último mensaje entrante |
| `auto` (enviado)                                             | una respuesta en un hilo iniciado por el cliente dentro de la ventana de respuesta; una plantilla transaccional aprobada (`quote_summary`, `charge_qr_link`, `quote_reminder`, `payment_confirmed`, `purchase_details`) cuyo cuerpo renderiza el código                                                                                                                         |

Los correos de factura a clientes (`invoice_delivery` con el PDF del proveedor, `invoice_void_notice`) también
son elementos del outbox: esperan la aprobación del directorio salvo que `INVOICE_EMAIL_DIRECT_SEND=true` (solo
la entrega; los avisos de anulación siempre esperan). El valor por defecto del código es `false`; producción usa
`true` (decisión del propietario: la entrega de la factura al cliente es automática). Las **solicitudes** de
factura al proveedor no son mensajes del outbox: salen automáticamente, a cualquier hora, pero solo a la única
dirección del proveedor configurada (`INVOICE_PROVIDER_EMAIL`), con un formato fijo renderizado por el código.
Consulta [docs/siat-invoicing.es.md](docs/siat-invoicing.es.md).

Al aprobar en el directorio, las reglas `never` se reevalúan contra el estado actual y no se pueden anular.

Entrega: WhatsApp sale por `WhatsAppOutbound`. El chat/voz web no tiene envío saliente, así que un aviso de pedido
(plantilla transaccional ligada a un pedido) para un canal sin adaptador saliente se envía por correo al correo de
contacto confirmado del pedido (`order_contacts`) y cuenta como `sent` solo si el proveedor de correo lo aceptó; si no,
queda `failed` (`no_contact_email`, `email_not_configured`, código del proveedor). Cualquier otro mensaje en ese canal
falla con `channel_not_supported`: una línea de log nunca es una entrega.

## 7. Base de conocimiento

- **Registro estructurado de políticas.** Los documentos (`policy`, `faq`, `script`, `product_sheet`,
  `contract_summary`) llevan `doc_id`, `version`, `valid_from`/`valid_to`, `policy_key`, `product_type`,
  `locale`, `source` y `facts` normativos escalares, todo versionado en conjunto.
- **Versionado.** La publicación es idempotente por **hash de contenido** (sha256 del contenido + los metadatos
  que aportan significado). Un documento modificado pasa a la versión _n+1_; la versión anterior se retira con
  `valid_to = nuevo valid_from`. Solo una versión activa por `doc_id` (índice único en la BD).
- **Recuperación.** Los fragmentos se convierten en embeddings `vector(256)` (pgvector, HNSW coseno) y se indexan
  con un `tsvector` (GIN). Los candidatos de ambos se fusionan con **reciprocal rank fusion** (k = 60) y luego se
  calcula una puntuación de confianza (similitud vectorial + cobertura de los términos de la consulta). Si la
  confianza máxima está por debajo de `KB_MIN_CONFIDENCE` (por defecto 0.30, ajustado para el embedder local por
  hashing; vuelve a ajustarlo para un modelo de embeddings real), el resultado es `confirmed=false` sin
  fragmentos y el agente no debe responder.
- **Punto en el tiempo.** `as_of` selecciona las versiones vigentes en ese instante; cada resultado lleva una
  cita (`doc_id`, `version`, `chunk_id`, vigencia, `content_hash`).
- **REGLA ESTRICTA — sin cifras en la KB.** Precios, tipos de cambio, buffers, montos y vencimiento de
  cotizaciones, estado pagado/activo, saldos y cifras del libro mayor nunca viven en la KB. El linter de ingesta
  (`src/domain/kb/lint.ts`) rechaza documentos cuyo título, contenido o hechos contengan contenido similar a
  precios, y toda respuesta de la KB lleva `structured_data_notice` más `use_tools_for` (p. ej. `get_prices`,
  `get_order_status`) cuando la consulta pide cifras o estados.

Detalles: [docs/knowledge-base.es.md](docs/knowledge-base.es.md).

## 8. Modelo de plugins multiproducto

Todo lo específico de cada producto está detrás de `ProductTypePlugin` (`src/domain/products/plugin.ts`): SKU y
unidad de precio, esquema estricto de hechos, elegibilidad, ciclo de vida, campos de confirmación (con
`mustMatchFact`), claves de política requeridas y un `Provisioner`. Pedidos, cotizaciones, cobros, libro mayor,
CRM y KB son compartidos. Los plugins se registran en `src/app.ts`. Detalles:
[docs/products.es.md](docs/products.es.md).

## 9. Liquidación y conciliación

- La comisión y los montos netos se conocen **solo** a partir de la liquidación del proveedor (webhook
  `settlement.confirmed`, o `GET /v1/settlements/latest` como vista de respaldo de solo lectura para
  `finance_supervisor`).
- Cada `settlement.confirmed` escribe exactamente un asiento `settlement_reported` en el libro mayor por
  `dispersionId` (índice único en la BD) con el bruto, la comisión, el neto y la cantidad reportados por el
  proveedor; el monto del asiento es el neto reportado.
- La conciliación es **por lote**: el bruto y la cantidad reportados se comparan con los pagos verificados que
  aún no cubren liquidaciones anteriores, y se verifica `gross − commission = net`. Cualquier discrepancia abre
  una tarea del directorio `settlement_alert` y **nunca se corrige automáticamente**. `settlement.rejected`
  también genera una alerta.
- Las filas de liquidación del proveedor no llevan id de cobro ni referencia `KPY-`, así que no se asume un
  cruce por transacción (`TODO-sync-with-kaia-pay`).

## 10. Libro mayor de solo anexado

- `ledger_entries` tiene triggers `BEFORE UPDATE OR DELETE` y `BEFORE TRUNCATE` que lanzan una excepción.
- Cada asiento guarda `prev_hash` y `entry_hash = sha256(canonical(prevHash, seq, at, kind, orderId,
amountMinor, currency, refs, reversesEntryId, memo, createdBy))`; los anexos se serializan con un advisory
  lock para que `seq` y la cadena sean lineales.
- Tipos: `payment_received`, `extra_payment_received` (un pago adicional real verificado, `refs.refundDue=true`;
  dinero recibido en la conciliación de liquidaciones, nunca ingreso del pedido, sin factura; lo devuelve una
  persona), `settlement_reported`, `reversal`.
- Los índices únicos permiten un `payment_received` por cobro del proveedor, un `extra_payment_received` por
  (proveedor, cobro, referencia de pago), un `settlement_reported` por dispersión y una reversión por asiento.
- Las correcciones son nuevos asientos `reversal` (monto negado, `reverses_entry_id`) que solo escribe
  `pnpm board ledger-reverse`.
- Los asientos guardan referencias del proveedor y montos, nunca datos personales.
- Recomendado en producción: el rol de BD de la aplicación tiene solo `SELECT, INSERT` sobre `ledger_entries`
  ([docs/deployment.es.md](docs/deployment.es.md)).

## 11. Canal de eventos de pago

`POST <WEBHOOK_PATH>` lee el cuerpo crudo (acotado por `WEBHOOK_MAX_BODY_BYTES`), lo verifica, lo inserta en
`payment_events` (único `(provider, event_id)` ⇒ deduplicación de reenvíos y repeticiones) y responde `200` de
inmediato. Un worker dentro del proceso vacía los eventos pendientes en secuencia (se activa con cada evento
nuevo y cada 30 s); un error de procesamiento marca el evento como `rejected` y abre una tarea
`payment_review`. La tabla `payment_events` es la cola durable.

### Canal WhatsApp

`GET|POST <WHATSAPP_WEBHOOK_PATH>` (solo con `WHATSAPP_ENABLED=true`) sigue el mismo patrón: verifica
`X-Hub-Signature-256` sobre el cuerpo crudo, guarda la entrega verificada minimizada en `whatsapp_events`
(deduplicada por hash del cuerpo), responde `200` y procesa de forma asíncrona. `ChannelGatewayService`
(determinista, sin IA) crea/asocia el lead por su id de WhatsApp, registra las interacciones entrantes
verificadas, mueve la ventana de 24 h del hilo desde la marca de tiempo del mensaje, deduplica por `wamid` y
encola `channel_work_items` para el agente de atención (MCP). Los mensajes de WhatsApp salientes pasan la
política de envío con reglas del canal (texto libre solo dentro de la ventana, sin marketing) y los entrega
`WhatsAppOutbound` por la Graph API, que registra los estados de entrega y cuenta los mensajes de servicio por
mes. Detalles: [docs/whatsapp.es.md](docs/whatsapp.es.md).

### Agente web (ElevenLabs) y traspaso de WhatsApp a la web

El agente web de ElevenLabs (chat + voz) es un cliente MCP con el rol `web_attention`. Un agente de WhatsApp
emite un enlace de un solo uso (`create_handoff_link`, token guardado solo como sha256); el agente web lo canjea
una vez (`resume_handoff`, actualización condicional atómica) y obtiene el contexto del lead.
`POST /webhooks/elevenlabs/post-call` verifica el HMAC `ElevenLabs-Signature` sobre el cuerpo crudo y guarda una
fila de uso por conversación (sin transcripción, sin audio); una conversación vinculada a un lead (mediante el
`X-Correlation-Id` del agente) recibe el resumen redactado como nota del CRM. La disponibilidad de voz bajo el
tope mensual es una regla pura del dominio que se expone al widget mediante `GET /public/web-agent/status`;
`get_channel_usage` informa el uso y las alarmas. Motivos de traspaso: los de WhatsApp (`quote`, `purchase`,
`long_support`, `voice_note`, `other`), `account` (emitido desde "Mi cuenta") y `web_resume` (emitido por código
para el mismo navegador, nunca por un agente). Aviso de pago para el widget de pregunta/respuesta:
`GET /public/web-agent/payment-status?cid=<id de conversación>` devuelve solo `{status, domain}` del pedido
reciente del lead vinculado (solo lectura, nunca llama al proveedor), y `POST /public/web-agent/resume` emite un
token `web_resume` de 15 minutos que el widget pasa como `handoff_token` cuando se reabre un chat cerrado.
Detalles:
[docs/channels/elevenlabs.es.md](docs/channels/elevenlabs.es.md).

### Cuentas de clientes ("Mi cuenta")

El código crea un cliente y sus suscripciones a partir de pagos verificados (después del commit, exactamente una
vez por pedido, más un barrido); nada se renueva automáticamente. Los clientes inician sesión sin contraseña
(código de un solo uso por correo vía Resend, Google OIDC opcional) en `/cuenta`, renuevan por la ruta existente
de cotización/términos/cobro y abren el agente web con un enlace de un solo uso con alcance de cliente cuyas
herramientas actúan solo sobre ese cliente. Los cambios sensibles son casos para personas. Los recordatorios de
renovación (30/15/7/1 días) son elementos del outbox que, por defecto, esperan la aprobación del directorio.
Detalles: [docs/customer-accounts.es.md](docs/customer-accounts.es.md).

### Control de saldo del mayorista (proveedor reseller)

Inactivo salvo que `OT_RC_ENABLED=true`. Al cotizar, el código compara el costo mayorista del pedido (+ margen)
con el saldo en vivo del proveedor reseller menos las reservas activas: si alcanza → una reserva (serializada sobre una
fila bloqueada de la BD) y activación automática después del pago; si no alcanza (o el saldo es ilegible) →
`pending_balance`, el agente debe leer un aviso fijo y registrar la aceptación del cliente antes del QR. Los
pedidos pendientes pagados esperan en `awaiting_balance` (correo a finanzas + webhook firmado, SLA de 2 horas
hábiles) hasta que finanzas los libera (`pnpm rc:release` o `POST /admin/rc/release-pending`);
`pnpm rc:sla-check` (que el servidor también ejecuta cada 5 minutos) gestiona los incumplimientos del SLA y
`pnpm rc:reconcile` es una vista de conciliación de solo lectura. Los topes en USD por pedido y por día
(guardados en la BD y auditados, ajustables con `pnpm rc:limits` o `/admin/rc/limits`; el tipo de cambio
USD→moneda de la cuenta con `pnpm rc:fx` o `/admin/rc/fx-rate`) envían todo lo demás a personas; antes de cada
llamada al proveedor reseller se escribe un asiento `rc_order_attempt` en el libro mayor de solo anexado del proveedor (`rc_ledger`, único
por pedido), así que nada se compra dos veces. Cada activación (inmediata o liberada) escribe una fila durable
`order_notices` en su transacción y el cliente recibe el correo de "licencia activa" y, cuando Meta la aprobó, la
plantilla de WhatsApp exactamente una vez ([docs/automatic-sale.es.md](docs/automatic-sale.es.md)). Nada mueve dinero (ni recargas ni reembolsos). La facturación
tributaria no es un paso del control: la transacción del pago verificado la encola una vez por cobro en ambas
rutas (ver Facturación SIAT más abajo). Detalles: [docs/reseller-provider-balance.es.md](docs/reseller-provider-balance.es.md).

### Facturación SIAT

La transacción del pago verificado escribe una fila en `invoice_jobs` (outbox transaccional, una por cobro). El
worker `InvoiceIssuanceService` (activado después del commit y cada `INVOICE_WORKER_INTERVAL_SECONDS`) toma
trabajos con `FOR UPDATE SKIP LOCKED` y un lease, arma la solicitud a partir del cobro pagado y la instantánea de
la cotización (código de producto por SKU, montos que deben cuadrar al centavo), asigna una referencia única
`OT-FAC-XXXXXX` y un Message-ID y la envía por correo mediante el puerto `InvoicingProvider` (proveedor de
facturación al que se llega por correo, clave de idempotencia de Resend). El proveedor responde con el PDF:
`POST /webhooks/email/resend` (verificado con Svix, a prueba de repeticiones, asíncrono) alimenta a
`InvoiceInboundService`, que verifica el remitente (lista de permitidos + DMARC o DKIM alineado), empareja la
respuesta (Message-ID → asunto → cuerpo), valida el PDF único (verificaciones acotadas, nunca se renderiza) y lo
acepta en una transacción (compare-and-set sobre el trabajo, `fiscal_documents`, fila en `invoices`, correo de
entrega). Todo lo demás — sin código de producto, monto que no coincide, SLA superado en el horario laboral del
proveedor, rebote, respuesta sin PDF, duplicado, sin emparejar — se convierte en una tarea `invoice_due`.
Reenvíos, anulaciones, reemisiones, líneas de usuarios adicionales y el enrutamiento de una respuesta son
exclusivos del directorio. Detalles: [docs/siat-invoicing.es.md](docs/siat-invoicing.es.md).

### Códigos de descuento de un solo uso

El dueño crea los códigos con `/admin/discount-codes` (token propio): alfanuméricos, de un solo uso, asociados a una
compra exacta (producto, plan, plazo, usuarios) y a un total final fijo en Bs (IVA incluido). Justo antes de
`issue_charge` el agente pregunta «¿Tienes un código de descuento?»; `apply_discount_code(quote_id, code)` (sin montos)
verifica la compra, reserva el código con una actualización condicional y cambia el monto de la cotización bajo su
bloqueo de fila mientras no tenga cobro (`quotes.discount_code_id`, `original_amount_minor`). El pago verificado lo marca
usado en la transacción del pago; un pedido que vence, se cancela o queda retenido por un cobro fallido lo libera en
`transitionOrder`, y un barrido (cada 5 minutos) libera cotizaciones/QR vencidos. Los intentos fallidos quedan en
`discount_code_events` (solo anexado), con límite por pedido, lead y conversación; los códigos desconocidos, mal
formados y desactivados reciben la misma respuesta. La pregunta la exige el código: el `issue_charge` de un agente
rechaza el primer QR de una cotización sin código (`discount_step_required`, sin cobro) hasta que `apply_discount_code`,
`remove_discount_code` o `decline_discount_code` la resuelvan (`quotes.discount_step_done_at`, migración 016); la
renovación desde el portal «Mi cuenta» no se bloquea. Detalle:
[docs/runbooks/discount-codes.es.md](docs/runbooks/discount-codes.es.md), modelo de amenazas §24.

## 12. Alternativas consideradas

| Decisión                  | Elegido                                                                                | Alternativas                             | Por qué                                                                                                                                                                                                                                                                        |
| ------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Almacén vectorial         | **pgvector** en el mismo PostgreSQL                                                    | BD vectorial separada (Qdrant, Pinecone) | Una base de datos, un respaldo, un límite transaccional; los documentos versionados y sus fragmentos se publican de forma atómica; el corpus es pequeño (políticas, FAQ), así que HNSW en Postgres alcanza de sobra; ningún proveedor adicional guarda documentos del negocio. |
| Acceso a datos            | **SQL plano** con `pg`                                                                 | ORM / query builder                      | La ruta del dinero depende de transacciones explícitas, advisory locks, índices únicos parciales y triggers; el SQL plano los mantiene visibles y revisables. Menos dependencias.                                                                                              |
| HTTP                      | **`node:http`**                                                                        | Express / Fastify                        | Pocas rutas; se necesita acceso al cuerpo crudo para el HMAC; menos dependencias y menos superficie de ataque.                                                                                                                                                                 |
| Lint/formato              | **ESLint (typescript-eslint, con tipos) + Prettier**                                   | Biome                                    | Las reglas con tipos (`no-floating-promises`, `no-misused-promises`) importan para código asíncrono de dinero; Biome es más rápido pero su cobertura con tipos es más limitada; la velocidad no es un cuello de botella a este tamaño.                                         |
| Ruta de pagos del backend | **API REST del proveedor con API key de comercio**                                     | Servidor MCP OAuth del proveedor         | El backend necesita creación idempotente de cobros, límites y secretos del lado del servidor sin un flujo OAuth de usuario; el MCP del proveedor no puede escribir webhooks y no reemplaza la API key. El MCP sigue siendo opcional para personas/herramientas.                |
| Transporte MCP            | **Streamable HTTP sin estado** (`POST /mcp`, respuestas JSON, sin sesiones)            | Sesiones con estado / SSE                | Cada solicitud se autentica y se limita a un agente; sin sesiones pegajosas; escalar horizontalmente es trivial; no hay nada que reanudar.                                                                                                                                     |
| Pagos asíncronos          | **Worker dentro del proceso + tabla `payment_events`**                                 | Cola externa (Redis, tipo SQS)           | La tabla ya da durabilidad y deduplicación; una pieza móvil menos a esta escala. Revisarlo al correr muchas réplicas.                                                                                                                                                          |
| Validación                | **zod** (entorno, entradas de herramientas, tablas de precios, payloads del proveedor) | Verificaciones a mano / JSON Schema      | Un solo lenguaje de esquemas para la configuración de arranque, los esquemas MCP y los adaptadores; los objetos estrictos rechazan claves desconocidas.                                                                                                                        |
| Dinero                    | **Unidades menores enteras, aritmética de tipo de cambio con bigint**                  | Floats / librerías decimales             | Exactitud sin dependencias; las conversiones a decimales del proveedor se basan en cadenas.                                                                                                                                                                                    |

## 13. Analítica y métricas

La base de datos es la fuente de verdad para el embudo, el abandono, los resultados de las conversaciones y la
lista de vacíos de la KB; los agentes los leen mediante herramientas MCP de solo lectura (`analytics:read`), y
atención/ventas/soporte registran resultados y preguntas sin respuesta (`analytics:write`, solo códigos o texto
redactado). Opcionalmente, el puerto `AnalyticsSink` exporta a PostHog (UE) eventos del lado del servidor,
seudónimos y de una lista de permitidos, después de cada commit, sin esperar respuesta (fire-and-forget) — la
analítica nunca puede afectar la ruta del dinero. Detalles y la tabla de roles:
[docs/analytics.es.md](docs/analytics.es.md).

## 14. Stack

Node.js ≥ 20.19, TypeScript (strict), `@modelcontextprotocol/sdk`, `zod`, `pg`, PostgreSQL con `pgvector`,
`jose` (modo JWT), `yaml` (front-matter de la KB), `undici` (agente proxy del proveedor reseller), Vitest 4,
ESLint + Prettier, pnpm.
