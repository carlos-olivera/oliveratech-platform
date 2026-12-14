# Cuentas de cliente ("Mi cuenta")

[English](customer-accounts.md) · [Español](customer-accounts.es.md)

## Resumen

- **Cliente automático:** al primer pago verificado de un lead (webhook firmado de Kaia Pay) el código crea el
  cliente (`cus_…`), su contacto inicial (correo o teléfono del lead, y el correo de administración confirmado
  por escrito para el aprovisionamiento) y la suscripción (`sub_…`) con su vencimiento. Nunca hay renovación
  automática (`auto_renew` siempre `false`, garantizado por la base de datos). La razón social y el NIT no se
  capturan en la cotización: se crea una tarea `account_review` para que el directorio (board) los complete.
- **Sin contraseñas:** se ingresa a `/cuenta` con un código de 6 dígitos enviado por correo (Resend) a un
  contacto de un cliente existente, o con Google (opcional, apagado por defecto). Sesiones cortas
  (12 h máx., 30 min de inactividad), cookie `__Host-ot_session`, protección CSRF.
- **Mi cuenta:** suscripciones (dominio, plan, usuarios, vencimiento, días restantes), facturas y comprobantes,
  solicitudes, conversaciones (solo canal y fecha), contactos. "Renovar" / "Sumar usuarios" crean una cotización
  por el camino existente (precios solo de la tabla de precios), muestran las condiciones vigentes con aceptación
  explícita y emiten el QR de Kaia Pay. Los cambios sensibles (contactos, razón social/NIT, dominio) **solo** abren
  un caso para una persona.
- **Asistente web:** el botón "Hablar con el asistente" crea un enlace de un solo uso (15 min) que abre el
  agente web (rol `web_attention`) ya identificado; sus herramientas de cuenta actúan solo sobre ese cliente.
- **Portal en su propio origen** (p. ej. `https://<your-portal-host>`), nunca el del sitio web.
- **Recordatorios:** 30/15/7/1 días antes del vencimiento (días calendario de La Paz); las suscripciones con un
  plazo menor a 12 meses (plan mensual) solo 7/1. Correo en todos los
  hitos, WhatsApp solo el día 1 con una plantilla de utilidad aprobada. Por defecto **todo espera aprobación
  del directorio** (`RENEWAL_REMINDERS_REQUIRE_APPROVAL=true`).
- **Reglas resueltas por el propietario (6 dic 2026, §12):**
  - **OTP directo:** el código de acceso por correo se envía sin aprobación; es una excepción documentada a "todo
    mensaje saliente necesita aprobación" (`AUTH_OTP_DIRECT_SEND=true`; con `false` el ingreso por correo queda
    desactivado). La otra es el correo de entrega de la factura SIAT cuando `INVOICE_EMAIL_DIRECT_SEND=true`
    ([siat-invoicing.es.md](siat-invoicing.es.md)).
  - **Asientos a mitad de período:** sumar usuarios antes del vencimiento abre un caso para una persona (sin
    prorrateo, no es autoservicio).
  - **NIT y razón social en facturas:** cada factura/comprobante guarda su propia copia de la razón social y el NIT
    y se conserva **unos 5 años** desde su fecha, **por confirmar con un abogado**; el borrado de un cliente no los
    quita y nada los elimina automáticamente.
  - **Sin acceso de solo lectura por dominio:** Google solo sirve para un correo de contacto verificado; ser usuario
    del dominio (`hd`) no da acceso.
  - **Correo de administración confirmado en la compra:** queda verificado (recibe los recordatorios aunque nunca
    haya ingresado).
  - **Baja y borrado:** pedirlo abre un caso humano; primero se cancela el servicio en el proveedor reseller y recién después
    se borran los datos (`erase-subject` no avanza mientras haya una suscripción sin cancelar).
  - **Fusión de clientes:** manual.

## 1. Decisiones tomadas donde el encargo dejaba una opción

| Tema                                   | Decisión                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Nombres de columnas                    | Las claves primarias son `id` con prefijos `cus_`, `cct_`, `sub_`, `inv_`, `otp_`, `ses_`, `rmd_` (convención del repositorio); las referencias son `customer_id`, `order_id`, …                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Cuándo se crea el cliente              | En el primer pago verificado **registrado** de un lead (también cuando ese pago queda retenido para revisión). Se aplica **después** de que se confirma la transacción del pago (hook posterior al commit en el worker de pagos) más un barrido idempotente (`AccountService.sync`, cada 5 min y al arrancar, `pnpm board accounts-sync`): un error de cuentas nunca puede bloquear ni revertir un pago verificado. `customer_order_links` (PK = id del pedido) garantiza que ocurra exactamente una vez.                                                                                                                                                                                                                                                                                                                                                                         |
| NIT / razón social                     | Ni los pedidos ni las cotizaciones los capturan (los datos de workspace son solo `{ domain }`). El cliente se crea con valores nulos y una tarea `account_review` (`customer_billing_data_missing`); el directorio los completa con `pnpm board customer-set-billing`. Cada fila de factura/comprobante guarda su propia copia (`legal_name`, `nit`, migración 006): tomada al crearse de la identidad de facturación del pedido cuando existe (emisión SIAT automática, migración 007) o del registro del cliente, completada cuando el directorio registra los datos más tarde (solo donde sigue nula), nunca sobrescrita (salvo una reemisión del directorio tras una anulación, que escribe un nuevo documento vigente).                                                                                                                                                      |
| Pagos retenidos                        | Un pago retenido para revisión (cotización tardía / vencida) crea el cliente y un comprobante pero **ninguna** suscripción (`effect = held_for_review`). Tras la revisión: `pnpm board subscription-apply-order <orderId>`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Inicio / vencimiento de la suscripción | Nueva: empieza en el pago, vence a `+ term` meses calendario (hora local de La Paz, ajustada a fin de mes). Renovación: `max(vencimiento actual, pago) + term` (sin cobertura retroactiva). Estado `pending` hasta que el pedido está `active` (aprovisionado); aprovisionamiento manual: `pnpm board subscription-activate <sub> --vendor-ref <id del proveedor reseller>`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| "Sumar usuarios"                       | Una cotización de renovación con más asientos (nuevo total desde el siguiente período). Las altas a mitad de período requieren prorrateo, que las tablas de precios no expresan, así que son un caso para una persona (`seats_now`). Reducir asientos tampoco es autoservicio. **Regla aprobada** (propietario, 6 dic 2026).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Renovación de nuestro propio tenant    | El plugin de workspace retiene los dominios cuyo MX ya apunta a la suite (`google_mx_manual_review`: los revisa una persona). Solo mediante `AccountService.createRenewalQuote` (portal / agente con alcance de cliente, `renewalOf` interno) y solo para la suscripción **activa** del cliente con el **mismo SKU y dominio y no menos asientos** se omite ese único motivo (`renewal_of_own_subscription`); los topes, otras retenciones y las políticas siguen aplicando. El `create_quote` genérico nunca lo obtiene. Toda renovación de workspace pagada queda **retenida** para una persona (`renewal_requires_manual`, el directorio la aplica con `subscription-apply-order` después de renovar en el proveedor); en productos sin renovación manual, una renovación pagada que cambia el SKU o reduce asientos queda retenida (`renewal_changes_plan_or_reduces_seats`). |
| Ruta del portal                        | `/cuenta`, servido por este servicio en `ACCOUNT_PORTAL_ORIGIN`, que debe ser su **propio origen** (el arranque falla si coincide con el sitio web público o con un origen del widget).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Estilo                                 | No hay tokens de marca en este repositorio: azul marino oscuro neutro / blanco, fuentes del sistema, sin recursos externos.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Auditoría                              | Reutiliza el `audit_log` de solo anexado (tool = `account:<event>`, rol `customer`/`board`/`system`/`agent`) solo con actores seudónimos (`customer:cus_…`, `email:<HMAC prefix>`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Casos                                  | Reutiliza `cases` con una nueva categoría `account_change` (+ tarea del directorio `account_review`). Solo el directorio puede resolverlo.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Almacenamiento de documentos           | Puerto `DocumentStorage`: con `STORAGE=postgres` los PDF fiscales se guardan en `fiscal_documents` (migración 007); si no, un adaptador en memoria. Una factura sin PDF guardado muestra "documento aún no disponible"; los comprobantes son HTML imprimible generado a partir de los datos del cobro.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Enlace del recordatorio                | `ACCOUNT_PORTAL_ORIGIN/cuenta` sin más (sin token): los recordatorios esperan aprobación en el outbox y pueden reenviarse; el inicio de sesión es con código.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Varias cuentas por correo              | La sesión está ligada a un contacto; el panel ofrece "Cambiar de cuenta" entre los clientes donde el mismo correo es un contacto activo.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

## 2. Modelo de datos (migraciones `005_customer_accounts.sql` y `006_invoice_billing_identity.sql`, aditivas)

```mermaid
erDiagram
  leads ||--o| customers : "origin lead"
  orders ||--o| customer_order_links : "applied once"
  customers ||--o{ customer_contacts : has
  customers ||--o{ subscriptions : has
  customers ||--o{ invoices : has
  charges ||--o{ invoices : "receipt / invoice"
  customers ||--o{ customer_sessions : has
  subscriptions ||--o{ renewal_reminders : "per cycle+milestone"
  outbox ||--o| renewal_reminders : queued
  customers ||--o{ handoff_links : "customer-scoped"
  customers ||--o{ web_conversation_links : "agent binding"
```

| Tabla                    | Notas                                                                                                                                                                                                                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `customers`              | razón social, NIT (dígitos, `^[0-9]{5,20}$`), dominio principal, `lead_id` UNIQUE, `created_from_order_id`, estado `active/suspended/closed`, `erased_at`; UNIQUE (nit, domain) cuando ambos están definidos                                                                            |
| `customer_contacts`      | tipo `email/phone`, valor normalizado, rol `admin/billing`, `verified_at`, `removed_at`; UNIQUE activo (customer, kind, value)                                                                                                                                                          |
| `subscriptions`          | dominio, tipo de producto + SKU del catálogo, asientos, `term_months`, inicio/vencimiento, `vendor_order_ref`, `auto_renew` NOT NULL DEFAULT false **CHECK (auto_renew = false)**, estado `pending/active/suspended/cancelled`, `created_from_order_id` UNIQUE, `last_renewal_order_id` |
| `invoices`               | tipo `invoice/receipt`, número SIAT, CUF (registros manuales; la 007 también admite filas automáticas con job + PDF), `issued_on` (fecha de La Paz), `pdf_ref` opaco; UNIQUE (charge, kind); copia de `legal_name` / `nit` (006), conservada al borrar                                  |
| `customer_order_links`   | pedido → cliente, suscripción, efecto (`customer_only`, `subscription_created`, `subscription_extended`, `held_for_review`)                                                                                                                                                             |
| `auth_otp_challenges`    | solo el HMAC del correo, del código y de la IP; intentos/máximo; como máximo un desafío abierto por correo (índice UNIQUE parcial)                                                                                                                                                      |
| `customer_sessions`      | sha256 del token, cliente, contacto, método, última actividad, vencimiento absoluto, revocación; la 006 exige un contacto en las filas nuevas (CHECK `contact_id IS NOT NULL OR revoked_at IS NOT NULL`, `NOT VALID`)                                                                   |
| `renewal_reminders`      | UNIQUE (subscription, cycle expiry, milestone, channel, contact): idempotencia del trabajo; `queued` (con id del outbox) o `skipped` (con motivo)                                                                                                                                       |
| `outbox` (+2 columnas)   | `contact_id`, `subscription_id`                                                                                                                                                                                                                                                         |
| `handoff_links` (004)    | + `customer_id`, `thread_id` admite nulo, motivo `account`, CHECK (thread or customer)                                                                                                                                                                                                  |
| `web_conversation_links` | + `customer_id` (vínculo con el cliente de una conversación del agente web)                                                                                                                                                                                                             |

Los adaptadores de memoria y de Postgres implementan los mismos puertos;
`test/integration/accounts-postgres.test.ts` comprueba la paridad, la concurrencia, la 005 sobre la 001–004 y la
006 sobre la 001–005.

## 3. Ciclo de vida

```mermaid
sequenceDiagram
  participant KP as Kaia Pay (signed webhook)
  participant PE as PaymentEventService
  participant AS as AccountService
  participant F as FulfillmentService
  participant B as board
  KP->>PE: charge.paid
  PE->>PE: ledger + order paid + invoice_due (one transaction)
  PE->>AS: applyPaidOrder (after commit; sweep retries)
  AS->>AS: customer (once per lead) + contacts + subscription (pending) + receipt + link
  AS-->>B: account_review: customer_billing_data_missing
  PE->>F: advance (provisioning)
  F->>AS: onOrderActive → subscription active, vendor ref, confirmed admin e-mail contact (verified)
  B->>AS: record-invoice (SIAT number, CUF, pdf ref) → resolves invoice_due (manual path)
```

La renovación (portal, agente con alcance de cliente o cualquier agente de ventas con `operation: renewal`) pasa
por `QuoteService.createQuote` → `acceptTerms` → `ChargeService.issueCharge` y luego por el mismo camino del
webhook. Una renovación de workspace pagada queda **retenida para una persona** (`awaiting_human`,
`renewal_requires_manual`, una tarea `account_review`; el vínculo de cuenta queda `held_for_review`): el código
nunca coloca la renovación en el proveedor reseller. Una persona renueva en el panel del proveedor y luego
`pnpm board subscription-apply-order <orderId>` extiende la suscripción correspondiente (mismo cliente, tipo de
producto y dominio) por el plazo del pedido ([automatic-sale.es.md §1](automatic-sale.es.md)).

**Plan mensual (etapa 1, `WORKSPACE_MONTHLY_ENABLED=true`, [products.es.md](products.es.md)):** un pedido de 1 mes
crea una suscripción con `term_months = 1` que vence un mes calendario después (31 de enero → 28/29 de febrero).
"Mi cuenta" muestra su período como `mensual`, preselecciona el plazo de 1 mes en el formulario de renovación (el
plazo anual sigue disponible) y cotiza 1 mes por defecto; cada renovación se paga con su propio QR y la completa
una persona como se indica arriba. Recordatorios: solo 7 y 1 día antes del vencimiento. Diferido a la etapa 2:
ciclos mensuales con un QR por ciclo, recordatorios automáticos D-5/D-1/D0/D+3, avisos de suspensión y cierre,
agregar usuarios, cambiar mensual ↔ anual y la llamada automática de renovación.

### Facturación SIAT (automática)

Con `INVOICING_ENABLED=true` la transacción del pago escribe un trabajo de factura en lugar de la tarea
`invoice_due`; la factura se solicita al proveedor de facturación por correo, y su respuesta en PDF se valida, se
guarda y se envía por correo al cliente ([siat-invoicing.es.md](siat-invoicing.es.md)); ese correo de entrega
espera la aprobación del directorio con el valor por defecto del código `INVOICE_EMAIL_DIRECT_SEND=false` y es
automático con `true`, el valor de producción (decisión del propietario). El formulario de aceptación de la
renovación en Mi cuenta pide los datos de facturación (NIT o CI y razón social, precargados del registro del
cliente) antes del QR; ambos pueden quedar en blanco — "Si no nos das NIT y razón social, queda en blanco." —
y entonces el pedido queda "sin factura" (no se solicita factura; Mi cuenta muestra "Factura en blanco (no se
proporcionó NIT ni razón social)" en su comprobante y en la suscripción; consulta
[siat-invoicing.es.md §17](siat-invoicing.es.md)). Mi cuenta lista las facturas automáticas con la descarga del
PDF (`/cuenta/documentos/<inv>`, solo el titular; el número se muestra cuando el proveedor lo indicó) y marca las
anuladas. `record-invoice` sigue funcionando como camino manual cuando la facturación está apagada o una persona
tomó el control; se rechaza mientras exista un documento automático o una solicitud espere al proveedor dentro
de su SLA (y cancela los trabajos que nunca llegaron al proveedor, que necesitan revisión o que superaron su
SLA).

## 4. Autenticación (sin contraseñas)

### Código de un solo uso por correo

1. `POST /cuenta/ingresar` (Origin + CSRF). Respuesta siempre genérica: _"Si el correo está registrado, te
   enviamos un código de acceso."_ Solo se crea un código si el correo es un contacto activo de un cliente no
   cerrado.
2. Código: `randomInt` de 6 dígitos; se guarda como `HMAC(AUTH_CODE_PEPPER, otp:<challengeId>:<code>)`; TTL
   `AUTH_OTP_TTL_MINUTES` (10); `AUTH_OTP_MAX_ATTEMPTS` (5) contados con un UPDATE condicional antes de comparar
   (tiempo constante); un desafío nuevo invalida el anterior; el consumo es un UPDATE condicional (gana uno).
3. Se envía **directamente** con Resend (no por el outbox), sin esperar la respuesta (el tiempo de respuesta no
   depende del proveedor). Contiene solo el código y una advertencia.
4. Si es correcto, marca como verificado cada contacto activo con esa dirección e inicia una sesión.

| Límite                           | Por defecto         | Dónde                                                        |
| -------------------------------- | ------------------- | ------------------------------------------------------------ |
| códigos por correo / 15 min      | 3                   | conteo en BD, silencioso (respuesta genérica: sin oráculo)   |
| códigos por correo / día         | 10                  | conteo en BD, silencioso                                     |
| solicitudes por IP / 15 min      | 10                  | en proceso, se responde abiertamente ("demasiados intentos") |
| solicitudes por IP / día         | 50                  | en proceso                                                   |
| códigos erróneos por IP / 15 min | 3× el límite por IP | en proceso                                                   |

La IP es la dirección del socket, o la **última** entrada de `X-Forwarded-For` con `TRUST_PROXY=true` (la misma
regla que en #10).

> **Resuelto (propietario, 6 dic 2026) — excepción a "todo mensaje saliente necesita aprobación".** Un código de
> inicio de sesión que espera aprobación no sirve, así que el correo del OTP se envía directamente. Es una
> excepción documentada (la otra es el correo de entrega de la factura SIAT cuando
> `INVOICE_EMAIL_DIRECT_SEND=true`): iniciada por el usuario, contenido solo de seguridad, sin marketing, solo a
> un contacto existente. `AUTH_OTP_DIRECT_SEND=true` (por defecto); el flag se mantiene para poder apagarlo, lo
> que desactiva el inicio de sesión por correo (Google sigue posible si está activado).

### Sesiones

32 bytes aleatorios (base64url) en `__Host-ot_session; Path=/; HttpOnly; Secure; SameSite=Lax`; solo se guarda
el sha256. Absoluta `SESSION_ABSOLUTE_HOURS` (12), inactividad `SESSION_IDLE_MINUTES` (30). Token nuevo en cada
inicio de sesión (el anterior que presenta el navegador se revoca) y al cambiar de cuenta; cerrar sesión revoca.
Cada solicitud vuelve a comprobar el cliente (no cerrado/borrado) y el contacto (no eliminado). Toda sesión está
ligada a un contacto: una sesión sin contacto (solo posible desde el inicio de sesión por dominio alojado, ya
eliminado) se revoca como inválida (`no_contact`).

### CSRF

Todo cambio de estado es un `POST` que debe (a) venir de `ACCOUNT_PORTAL_ORIGIN` (`Origin`, o `Referer` cuando el
navegador omite `Origin`; las páginas envían `Referrer-Policy: same-origin`) y (b) llevar un token sincronizador
`HMAC(key, "csrf:session:<id>")` (o ligado al nonce `__Host-ot_login` antes del inicio de sesión). SameSite=Lax es
una tercera capa. El único `GET` que cambia estado es el callback de Google, protegido por state + PKCE.

### Google (OIDC), apagado por defecto

`AUTH_GOOGLE_ENABLED=true` + `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET` + `AUTH_GOOGLE_REDIRECT_URL`
(debe ser `<ACCOUNT_PORTAL_ORIGIN>/cuenta/google/callback`). Flujo de código de autorización con PKCE S256;
`state` y `nonce` se guardan en una cookie `__Host-ot_oidc` firmada con HMAC de 10 minutos. El ID token se verifica
con `jose` contra el JWKS de Google: RS256, `iss` ∈ {`https://accounts.google.com`, `accounts.google.com`},
`aud` = client id, `exp`, `nonce`, `email_verified = true`. Habilitación — la única: el correo es un contacto
**verificado** de un cliente con una suscripción activa **y** Google es la autoridad para esa dirección
(`@gmail.com`, o su dominio es igual al `hd` del token) — una cuenta de Google de consumo creada con una dirección
de empresa sigue "verificada" después de que su dueño pierde el buzón. La sesión siempre queda ligada a ese
contacto. El claim `hd` por sí solo nunca habilita a nadie: **no** hay acceso a todo el dominio ni de solo
lectura (decisión del propietario, 6 dic 2026). Los contactos no verificados ingresan primero con el código por
correo.

## 5. Rutas del portal (`/cuenta`, solo con `ACCOUNT_PORTAL_ENABLED=true`)

| Ruta                                        | Método | Propósito                                                          |
| ------------------------------------------- | ------ | ------------------------------------------------------------------ |
| `/` (solo en el origen del portal)          | GET    | `302` → `/cuenta` (la misma ruta en otros hosts sigue dando 404)   |
| `/cuenta`                                   | GET    | inicio de sesión, o el panel                                       |
| `/cuenta/ingresar`, `/cuenta/verificar`     | POST   | solicitar / verificar el código                                    |
| `/cuenta/google`, `/cuenta/google/callback` | GET    | inicio de sesión con Google                                        |
| `/cuenta/salir`, `/cuenta/cambiar`          | POST   | cerrar sesión, cambiar de cuenta                                   |
| `/cuenta/renovar`                           | POST   | cotización de renovación (asientos ≥ actuales, plazo del catálogo) |
| `/cuenta/cotizacion/<quo_…>`                | GET    | cotización, textos exactos de las políticas, QR cuando se emitió   |
| `/cuenta/cotizacion/<quo_…>/aceptar`        | POST   | aceptación explícita (casilla) → QR                                |
| `/cuenta/documentos/<inv_…>`                | GET    | comprobante (HTML) o PDF de la factura (puerto de almacenamiento)  |
| `/cuenta/solicitud`                         | POST   | solicitud de cambio o de borrado → caso + tarea `account_review`   |
| `/cuenta/agente`                            | POST   | traspaso con alcance de cliente → `PUBLIC_WEB_BASE_URL/?h=<token>` |

Toda respuesta: `Cache-Control: no-store`, CSP `default-src 'none'; style-src 'self'; img-src 'self' data: https:;
form-action 'self' <website origin>; frame-ancestors 'none'; base-uri 'none'`, `X-Frame-Options: DENY`,
`nosniff`. Sin JavaScript, sin CDN, cada valor escapado en HTML, solo ids (nunca correos) en las URL. Ids de otros
clientes → 404. La página de la cotización rechaza la aceptación si alguna política cambió después de la
cotización (se necesita una cotización nueva).

## 6. Alcance del agente web (amplía #10)

`POST /cuenta/agente` genera un traspaso **con alcance de cliente** (la misma tabla `handoff_links`: solo el
sha256 del token, un solo uso, `ACCOUNT_HANDOFF_TTL_MINUTES` = 15, uno nuevo revoca el anterior, ≤ 10 por cliente
por día). `resume_handoff` (enlaces con alcance de cliente: **solo web_attention**, cuyo id de conversación es por
visitante) devuelve `source_channel: 'account'`, el lead y un contexto mínimo del cliente (id del cliente, razón
social, resumen de suscripciones, casos abiertos) y vincula la conversación (`X-Correlation-Id` →
`web_conversation_links.customer_id`) durante `ACCOUNT_AGENT_BINDING_HOURS` (2).

| Herramienta              | Roles         | Capacidad         | Notas                                                    |
| ------------------------ | ------------- | ----------------- | -------------------------------------------------------- |
| `get_customer_account`   | web_attention | `account:read`    | contactos enmascarados                                   |
| `list_subscriptions`     | web_attention | `account:read`    |                                                          |
| `request_renewal_quote`  | web_attention | `quote:create`    | camino de cotización existente; sin montos en la entrada |
| `request_account_change` | web_attention | `account:request` | abre un caso (también `erasure`); no cambia nada         |

Ninguna recibe un id de cliente: sin el vínculo devuelven `forbidden`, y una suscripción de otro cliente es
`not_found`. Una conversación ya vinculada a un cliente nunca se vuelve a vincular a otro (el segundo enlace se
rechaza). `create_handoff_link` (WhatsApp) no puede usar el motivo `account`. En una conversación vinculada,
`get_billing_details` / `set_billing_details` (también de `web_attention`) actúan solo sobre los pedidos de ese
cliente.

## 7. Recordatorios de renovación

`pnpm board renewal-reminders [--dry-run]` (programarlo a diario). Para suscripciones `active`/`pending` que vencen
en 30/15/7/1 días calendario de La Paz (plazos menores a 12 meses, es decir el plan mensual: solo 7/1): correo en cada hito al correo de contacto que el cliente
leyó de vuelta y confirmó antes del QR (contacto del cliente con `source = order_contact`; desde el 14 dic 2026 se
comprueba con un código de un solo uso en el chat antes del QR y se guarda **verificado** — los pedidos anteriores lo
guardaron sin verificar, válido sin OTP); solo si no
hay ninguno, a cada contacto de correo admin/billing **verificado** (el correo de administración confirmado en la
compra está verificado desde el inicio). El puerto de correo tiene un solo destinatario (sin CC), así que la
dirección del administrador es un respaldo, no una segunda copia; WhatsApp solo a 1 día, al identificador de WhatsApp del lead de origen, con la
plantilla de utilidad `RENEWAL_REMINDER_WA_TEMPLATE` (parámetros: `{{1}}` dominio, `{{2}}` fecha de vencimiento,
`{{3}}` enlace a Mi cuenta). Si falta la plantilla / el canal / el contacto → una fila `skipped` con el motivo.
Idempotente por ciclo de suscripción, hito, canal y destinatario. Texto: fecha absoluta, sin montos, sin token,
"No se renueva automáticamente".

| `RENEWAL_REMINDERS_REQUIRE_APPROVAL` | Qué ocurre                                                                                                                                                                                                                                                                                                 |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `true` (por defecto)                 | Cada elemento queda `pending_approval` + tarea `draft_approval`; nada sale hasta `pnpm board approve-draft`.                                                                                                                                                                                               |
| `false`                              | Decide la política normal de envío: un recordatorio transaccional se envía automáticamente **solo** si el lead tiene un consentimiento transaccional registrado (o, en WhatsApp, un hilo iniciado por el cliente) y ningún caso abierto de dinero/legal; si no, sigue siendo un borrador. Marketing nunca. |

En la entrega (aprobación o automática) el recordatorio se rechaza como `reminder_stale` si la suscripción se
renovó, se canceló o ya venció, o si el contacto se eliminó. El correo sale por el puerto `EmailSender`
(`NOTICES_EMAIL_FROM`).

## 8. Operaciones del directorio

`accounts-sync`, `record-invoice <orderId> <siat> <cuf> [--pdf-ref]`, `customer-set-billing <cus> [--legal-name]
[--nit]`, `customer-contact-add <cus> email|phone <value> admin|billing`, `customer-contact-remove <cct>`,
`subscription-apply-order <orderId>`, `subscription-activate <sub> [--vendor-ref]`, `subscription-cancel <sub>`
(registra una cancelación ya hecha en el proveedor reseller; sin llamada a la API del proveedor), `renewal-reminders`.
Todas auditadas.

## 9. Privacidad y conservación

- La exportación (`export-subject`) incluye la cuenta (sesiones sin hashes de token).
- El borrado es un **caso humano que primero cancela en el proveedor reseller** (decisión del propietario, 6 dic 2026):
  1. El cliente (Mi cuenta → "Dar de baja la cuenta y borrar mis datos") o el agente web
     (`request_account_change` con `erasure`) lo **solicita**: un caso `account_change` (de dinero/legal, así que
     los mensajes salientes al titular necesitan aprobación mientras esté abierto) y una tarea `account_review`
     `account_change:erasure` con los ids de las suscripciones y las referencias de pedido del proveedor. No se
     cancela ni se borra nada. Si el cliente ya tiene un caso de borrado abierto, se reutiliza.
  2. Una persona cancela el servicio en el proveedor reseller y luego ejecuta `pnpm board subscription-cancel <sub>` para
     cada suscripción (solo estado `cancelled`, auditado).
  3. `pnpm board erase-subject <leadId>`. Mientras alguna suscripción no esté `cancelled` **no hace nada** y
     devuelve `{ deferred: true, reason: 'vendor_subscription_active', caseId, subscriptionIds, vendorOrderRefs }`
     (abriendo o reutilizando el caso de borrado): nunca un borrado a medias.
  4. Cuando todas están canceladas se completa: se eliminan los contactos, las sesiones, los desafíos OTP de los
     correos de contacto, los recordatorios, los elementos del outbox con alcance de cliente y los vínculos con el
     agente; las suscripciones pierden su dominio; la fila del cliente pasa a ser seudónima (`legal_name`, `nit`,
     `primary_domain` nulos, `closed`, `erased_at`).
- **Se conservan** al borrar: las filas de facturas/comprobantes **con su copia de la razón social / NIT** (ids,
  número SIAT, CUF, fecha, referencia del documento), los PDF guardados, los vínculos con pedidos y el libro
  mayor. Conservación prevista: **unos 5 años desde `issued_on`** (`TAX_INVOICE_RETENTION_YEARS = 5`) — un supuesto
  operativo **por confirmar con un abogado**; aquí no se cita ninguna norma. Nada los elimina automáticamente y
  quedan fuera de la purga de `RETENTION_DAYS`. **Pendiente:** una purga posterior de la identidad en las
  facturas tras ese período espera la confirmación legal.
- Purga (`privacy:purge`): desafíos OTP después de 24 h; sesiones 7 días después de su vencimiento/revocación; no
  se purgan los leads cuyo cliente tiene una suscripción que vence después del corte; un cliente inactivo con una
  suscripción aún no cancelada se informa en `deferredLeadIds` (se abre o reutiliza el caso de borrado), no se
  borra. Las filas de auditoría siguen la política existente (se conservan, sin datos personales).
- Sin eventos de analítica nuevos; `handoff_link_sent` acepta `source_channel: 'account'`.

## 10. Interacción con el PR #10

Reutiliza `handoff_links` (+ `customer_id`), `resume_handoff`, `web_conversation_links` (+ `customer_id`), el rol
`web_attention`, la regla de IP del cliente y `PUBLIC_WEB_BASE_URL/?h=`. El traspaso de WhatsApp no cambia; la
`004` conserva su checksum. Un enlace que lleva un cliente reemplaza a un enlace anterior sin cliente para la
misma conversación.

## 11. Qué debe configurar el propietario

1. Resend: dominio remitente verificado; `RESEND_API_KEY`, `AUTH_EMAIL_FROM` (y opcionalmente
   `NOTICES_EMAIL_FROM`).
2. `ACCOUNT_PORTAL_ENABLED=true`, `ACCOUNT_PORTAL_ORIGIN` (un origen https dedicado, p. ej.
   `https://<your-portal-host>`, que llega a este servicio en `/cuenta`), `AUTH_CODE_PEPPER` (≥ 32 caracteres
   aleatorios, en el gestor de secretos; rotarlo invalida los códigos abiertos y los formularios CSRF).
3. Google (opcional): cliente OAuth "Web application" con la URI de redirección
   `<ACCOUNT_PORTAL_ORIGIN>/cuenta/google/callback`, scopes `openid email`; define `GOOGLE_OAUTH_CLIENT_ID`,
   `GOOGLE_OAUTH_CLIENT_SECRET`, `AUTH_GOOGLE_REDIRECT_URL` y `AUTH_GOOGLE_ENABLED=true`.
4. WhatsApp: una plantilla de **Utilidad** (los 3 parámetros del cuerpo indicados arriba) y
   `RENEWAL_REMINDER_WA_TEMPLATE`.
5. Programa `pnpm board renewal-reminders` a diario y mantén `pnpm privacy:purge` a diario.
6. Sitio web: ante `?h=` desde Mi cuenta, compórtate como en #10 (pasa `handoff_token`, quita `h`) y mantén la
   cabecera `X-Correlation-Id` de ElevenLabs.
7. Almacenamiento de documentos: con `STORAGE=postgres` los documentos fiscales se guardan en `fiscal_documents`
   (migración 007); los PDF registrados manualmente con `record-invoice --pdf-ref` deben usar una referencia
   `fdoc_…` para poder descargarse.

## 12. Decisiones resueltas (propietario, 6 dic 2026)

Las preguntas que quedaron abiertas en la primera versión de este documento las decidió el propietario el 6 dic 2026. Ahora son reglas, no preguntas:

1. **OTP enviado directamente.** El correo con el código de inicio de sesión es una excepción documentada a "todo
   mensaje saliente necesita aprobación" (iniciado por el usuario, solo de seguridad, sin marketing); la otra es
   el correo de entrega de la factura SIAT, que es automático solo con `INVOICE_EMAIL_DIRECT_SEND=true` (valor por
   defecto del código `false`; producción usa `true`, decisión del propietario). `AUTH_OTP_DIRECT_SEND=true` sigue
   siendo el valor por defecto; el flag se mantiene para poder apagarlo, lo que desactiva el inicio de sesión por
   correo.
2. **Los cambios de asientos a mitad de período abren un caso humano** (`seats_now`): sin prorrateo, no es
   autoservicio. Sumar asientos es autoservicio solo como renovación desde el siguiente período.
3. **El NIT y la razón social se conservan en las facturas unos 5 años — por confirmar con un abogado.** Las filas
   de facturas/comprobantes copian `legal_name` y `nit` (migración 006; los comprobantes en el primer pago
   verificado, las facturas SIAT al registrarse, completados cuando el directorio registra los datos más tarde,
   nunca sobrescritos). El borrado vuelve seudónima la fila del cliente pero conserva esos campos y los PDF
   guardados. `TAX_INVOICE_RETENTION_YEARS = 5` desde `issued_on` es un supuesto operativo, no una norma citada.
   Sin eliminación automática; una purga posterior de la identidad en las facturas es un pendiente que espera la
   confirmación legal.
4. **Sin acceso de solo lectura para todo el dominio.** El inicio de sesión con Google funciona solo para un correo
   de contacto verificado de un cliente con una suscripción activa, donde Google es la autoridad para esa
   dirección; la sesión siempre queda ligada a ese contacto. Se eliminaron el inicio de sesión por dominio alojado
   (`hd`), las sesiones de solo lectura y sus vistas del portal. `listByDomain` queda solo para la revisión de
   cuentas (tareas del directorio por dominio duplicado).
5. **El correo de administración confirmado en la compra cuenta como verificado.** `adminEmail` / `accountEmail`
   de los valores de aprovisionamiento confirmados del pedido se guardan como verificados (un contacto existente
   no verificado con esa dirección se marca como verificado), en el primer pedido pagado y cuando el pedido pasa a
   `active`. El correo/teléfono propio del lead no queda verificado solo porque el lead exista.
6. **Una solicitud de borrado abre un caso humano que cancela en el proveedor reseller** (§9): solicitud → caso + tarea del
   directorio con las referencias del proveedor; la persona cancela en el proveedor y ejecuta
   `subscription-cancel`; `erase-subject` se aplaza mientras alguna suscripción no esté cancelada y se completa
   después, conservando las facturas con su copia de NIT/razón social.
7. **La fusión de clientes sigue siendo manual.** No hay función de fusión; dos clientes de la misma empresa (dos
   leads) los gestiona una persona.
