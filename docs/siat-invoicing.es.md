# Facturación SIAT al pagar mediante un proveedor por correo (facturación en línea)

[English](siat-invoicing.md) · [Español](siat-invoicing.es.md)

## Resumen

- **Qué pasa:** cuando el proveedor de pagos confirma un pago (webhook firmado y verificado), en la **misma
  transacción** que registra el pago el sistema crea un trabajo de facturación (`invoice_jobs`, uno por cobro). Un
  proceso interno envía por **correo** una solicitud de factura en texto plano al **proveedor de facturación** (la
  plataforma nunca habla con el SIN). El proveedor emite la factura y **responde con el PDF**. La respuesta llega
  por Resend Inbound (webhook firmado); el sistema la asocia a la solicitud, valida el PDF, lo guarda y lo envía al
  cliente. La factura también queda en "Mi cuenta" para descargar (solo PDF; no hay XML).
- **Qué debe dar el cliente antes del QR:** "¿A nombre de quién emitimos la factura? Necesito NIT o CI y razón
  social. Si no nos das NIT y razón social, queda en blanco." (y el correo para la factura, opcional: debe ser un correo
  verificado en la conversación con un código de un solo uso —o, en el portal, un correo verificado de la cuenta—, si
  no `email_not_verified`; sin él la factura va al correo de contacto verificado del pedido). Ambos datos son opcionales: **si el cliente no da NIT y razón
  social, no se emite factura** ("sin factura": no se pide factura al proveedor, no hay tarea, el pedido figura
  "Factura en blanco" en Mi cuenta). La elección debe quedar registrada antes del QR (datos completos o "sin factura");
  sin ninguna de las dos el QR no se emite (`datos_facturacion_faltantes`); con solo uno de los dos, error
  `datos_facturacion_incompletos`. Una empresa extranjera sin registro en Bolivia usa `99001` (tipo OD). Después
  del QR los datos ya no se cambian por herramientas: se abre un caso para una persona.
- **Horario:** la solicitud sale **a cualquier hora**; el plazo del proveedor (`INVOICE_PROVIDER_SLA_MINUTES`, 120
  minutos hábiles por defecto) se cuenta solo en su horario (lun–vie 08:00–18:00, sáb 08:00–16:00, La Paz, sin
  feriados configurados). Vencido el plazo sin PDF aceptado, una persona recibe **una** tarea
  (`provider_sla_exceeded`). Nunca se reenvía automáticamente. No se promete al cliente una hora de entrega.
- **Lo que siempre va a una persona:** producto sin código del proveedor o plazo distinto de 12 o 1 meses, montos que no
  cuadran al centavo, respuesta sin PDF o con un PDF inválido, respuesta que no se puede asociar, segundo PDF para
  una factura ya entregada, respuesta a una anulación, rebote del correo al proveedor.
- **Anulación:** solo una persona, con `pnpm board invoice-void --job … --reason … --case …`, dentro del plazo del
  SIN (5.º día hábil del mes siguiente). Se envía un correo `ANULACION` con el PDF original; la anulación se marca
  solo cuando una persona confirma la respuesta del proveedor (`invoice-void-confirm`). Ningún agente puede anular,
  reenviar, aceptar respuestas ni facturar usuarios adicionales.
- **Correo al cliente:** el valor por defecto del código es `INVOICE_EMAIL_DIRECT_SEND=false` (el envío espera la
  aprobación del directorio (board)). En producción se usa `true`, así que la entrega de la factura al cliente es
  automática (excepción documentada: documento fiscal de una compra del cliente, plantilla fija, sin publicidad).
- **Configuración (nunca en el repositorio):** dirección del proveedor, nuestra dirección de envío, remitentes
  permitidos, NIT y razón social del emisor, secreto del webhook, clave de Resend. Todo apagado por defecto.
- **Prueba de humo en producción (§16):** `pnpm board invoice-smoke-test --customer-email <tu correo>` envía al
  proveedor una solicitud marcada `PRUEBA` (Bs 1,00, sin cobro ni pedido) y comprueba todo el circuito de vuelta,
  con la facturación todavía apagada y sin los datos del emisor.

## 1. Flujo

```mermaid
sequenceDiagram
  participant KP as Payment provider (signed webhook)
  participant PE as PaymentEventService
  participant DB as PostgreSQL
  participant W as InvoiceIssuanceService (worker)
  participant RS as Resend (send + inbound)
  participant P as Invoicing provider (e-mail)
  participant IN as InvoiceInboundService
  participant M as MessagingService / outbox
  participant B as board
  KP->>PE: charge.paid
  PE->>DB: ONE transaction: ledger + order paid + invoice_jobs(seq 0, key = charge id)
  PE->>W: kick (after commit; also every INVOICE_WORKER_INTERVAL_SECONDS)
  W->>DB: claim (FOR UPDATE SKIP LOCKED, lease) → sending
  W->>W: request from charge + quote snapshot + billing identity (or → needs_review)
  W->>DB: reference OT-FAC-XXXXXX + our Message-ID (stored before the send)
  W->>RS: request e-mail (Idempotency-Key, Message-ID) → sent_to_provider, SLA deadline
  RS->>P: plain-text request
  P-->>RS: reply with the invoice PDF (to our address)
  RS->>IN: email.received (Svix-signed) → 200 + pending row (replay-safe)
  IN->>RS: GET /emails/receiving/{id}, attachment download (allow-listed host, ≤ 5 MB)
  IN->>IN: sender allow-list + DMARC or aligned DKIM, match, PDF checks
  IN->>DB: ONE transaction: fiscal PDF ref, job validated (compare-and-set), invoices row, resolve invoice_due, outbox
  IN->>M: deliver PDF to the customer (direct) — or draft_approval task (default)
  W-->>B: invoice_due tasks (needs_review, SLA, bounces, duplicates, void replies)
```

Cuando la facturación está desactivada (`INVOICING_ENABLED=false`, el valor por defecto), o el proveedor o el
emisor no están configurados, la transacción de pago mantiene el comportamiento actual: una tarea `invoice_due`
(`payment_received_issue_tax_invoice`) y la vía manual `pnpm board record-invoice`.

Cuando la identidad de facturación del pedido es **"sin factura"** (§17), la transacción de pago no solicita nada:
ni trabajo ni tarea, esté la facturación activada o no.

### 1a. Disparador y punto de entrada: `enqueueInvoice` (pago confirmado, no activación)

La solicitud de factura la dispara el **pago confirmado** (webhook verificado del pago QR), nunca la activación de
la licencia, el cumplimiento ni el aprovisionamiento. Un pedido pagado puede esperar —p. ej. hasta que se recargue
el saldo del mayorista—, quedar retenido para revisión o no llegar a activarse: la factura se debe igual, porque el
dinero se recibió.

Hay una sola ruta de código (`src/application/invoice-enqueue.ts`):

- `enqueueInvoiceInTx(tx, ctx, { orderId, chargeId, paidAt, createdBy, refs? })`: con alcance de transacción. El
  servicio de eventos de pago la llama dentro de la transacción de pago (libro mayor + pedido pagado + esto, de
  forma atómica).
- `services.invoicing.enqueueInvoice(orderId, createdBy?)`: punto de entrada de la aplicación. Busca el cobro
  pagado **verificado** del pedido (cobro `paid` para la cotización vigente del pedido, con un asiento
  `payment_received` en el libro mayor que no esté revertido), ejecuta `enqueueInvoiceInTx` en su propia
  transacción y activa el worker.

Resultado `{ status, jobId, taskId }`:

| `status`           | Significado                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `enqueued`         | se escribió un trabajo nuevo (seq 0, clave = id del cobro); el worker envía el correo de solicitud                 |
| `already_enqueued` | el cobro ya tiene un trabajo (el escrito al pagar, o una reemisión): se devuelve, nunca un segundo                 |
| `human_task`       | facturación inactiva: la tarea `invoice_due` `payment_received_issue_tax_invoice` (se abre una vez y se reutiliza) |
| `not_requested`    | el pedido está registrado "sin factura" (sin NIT ni razón social): ni trabajo ni tarea, no se envía nada           |
| `already_invoiced` | una persona ya registró la factura de este cobro (vía manual): no hay nada que hacer                               |
| `no_paid_charge`   | el pedido no tiene un cobro pagado verificado (pedido desconocido, impago o pago revertido)                        |

`not_requested` proviene **solo** de una elección "sin factura" guardada. Un pedido **sin ninguna** identidad de
facturación (pedidos antiguos pagados antes de 007, o `INVOICE_REQUIRE_BILLING_IDENTITY=false`) mantiene el
comportamiento anterior: un trabajo (que va a una persona con `billing_identity_missing`) o, con la facturación
apagada, la tarea humana. La factura nunca se omite por falta de datos.

Integración con el flujo de saldo del mayorista ([reseller-provider-balance.es.md](reseller-provider-balance.es.md) §7):
ambas rutas de la compuerta (reservada y con saldo pendiente) se apoyan en la única llamada a `enqueueInvoiceInTx`
de la transacción de pago; la activación, `awaiting_balance`, la liberación de finanzas o un pedido fallido en el proveedor reseller
nunca crean ni omiten una factura. `services.invoicing.enqueueInvoice(orderId)` puede llamarse en cualquier momento
después del pago; es idempotente y seguro de llamar repetida o concurrentemente (índice único `(charge, seq)`; una
carrera perdida devuelve el trabajo del ganador). No espera ni depende de la activación, y nada más crea trabajos
de facturación. Normalmente el trabajo ya existe desde la transacción de pago, así que la llamada devuelve
`already_enqueued`; solo crea uno para cobros pagados mientras la facturación estaba apagada (y luego se encendió).

Pagos retenidos: un pago recibido después de que venció la cotización (pago tardío, pedido `awaiting_human`) o en
un estado inesperado del pedido **se factura igual**: la plataforma no tiene una vía automática de reembolso; un
reembolso es un caso humano, y el directorio gestiona la factura de una venta reembolsada (`invoice-void` dentro
del plazo del SIN).

## 2. Máquina de estados del trabajo

```mermaid
stateDiagram-v2
  [*] --> queued: payment transaction (seq 0) / board re-issue or add-users (seq n)
  queued --> sending: claim (lease)
  failed_retryable --> sending: claim when due (backoff)
  sending --> sending: lease expired (crashed worker): same Message-ID and key
  sending --> sent_to_provider: e-mail accepted by Resend
  sending --> failed_retryable: transient (max attempts → task, escalated)
  sending --> rejected: refused by the e-mail service → task
  sending --> needs_review: no product code / amount mismatch / no billing identity
  sent_to_provider --> validated: PDF reply accepted
  sent_to_provider --> needs_review: reply without PDF / invalid PDF / content mismatch (if required)
  needs_review --> validated: later valid reply, or board invoice-accept-inbound
  sent_to_provider --> sent_to_provider: board invoice-resend (REENVÍO, same reference)
  validated --> void_requested: board invoice-void (ANULACION e-mail)
  void_requested --> voided: board invoice-void-confirm
  queued --> cancelled: manual record-invoice / replaced by add-users
  needs_review --> cancelled: manual record-invoice
  validated --> [*]
  voided --> [*]
```

- Un trabajo está **vivo** salvo que esté `rejected`, `cancelled` o `voided`; como máximo un trabajo vivo por cobro
  (índice único).
- `escalated_at` se fija cuando el trabajo pasa a una persona. Los trabajos escalados no enviados no se vuelven a
  tomar hasta `pnpm board invoice-retry <jobId>` (solo para trabajos nunca enviados). La escalada por SLA mantiene
  `sent_to_provider`: una respuesta tardía se sigue aceptando.
- Espera entre envíos: 30 s × 2^(intentos−1), con tope de 30 min, ±20 % de variación aleatoria;
  `INVOICE_MAX_ATTEMPTS` (8).

## 3. Correo de solicitud (formato exacto)

Referencia: `OT-FAC-` + 6 caracteres en base32 de Crockford (`0-9A-Z` sin `I L O U`), obtenidos de aleatoriedad
criptográfica, única por trabajo (índice único; ante una colisión se vuelve a generar), guardada antes del primer
envío y nunca modificada.

Asunto `Solicitud de factura OT-FAC-7K3Q9X`; texto plano, en español, un campo etiquetado por línea, montos en
formato boliviano (`1.234,50`, siempre `Bs`). Ejemplo (cifras ficticias de ejemplo y datos ficticios):

```
Solicitud de factura

Referencia: OT-FAC-7K3Q9X

Ítem 1
Código de producto: GWS-START-ANUAL
Cantidad: 3
Precio unitario: Bs 996,00
Subtotal: Bs 2.988,00

Total factura: Bs 2.988,00

Tipo de documento: NIT
Número de documento: 1000000010
Razón social: EMPRESA FICTICIA S.R.L.
Correo del cliente: cliente@example.com

Gracias.
Olivera Tech
```

(La firma es el `tradeName` del emisor tomado de la configuración; todos los valores anteriores son ficticios.)

| Comprador                     | Líneas                                                                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| NIT                           | `Tipo de documento: NIT`, `Número de documento: <nit>`, `Razón social: …`                                                            |
| CI (+ complemento)            | `Tipo de documento: CI`, `Número de documento: <ci>`, `Complemento: 1A` (solo si existe)                                             |
| CEX / PAS / OD                | `Tipo de documento: CEX` (`PAS`, `OD`) y el número                                                                                   |
| Empresa extranjera sin NIT/CI | `Tipo de documento: OD`, `Número de documento: 99001` (esta rama no guarda un id extranjero)                                         |
| `Correo del cliente`          | correo de facturación → contacto de facturación verificado → contacto admin verificado → correo del lead; se omite si no hay ninguno |

- Los pedidos "sin factura" no producen ninguna solicitud (no existe una solicitud `S/N` / `0`: un NIT en blanco
  significa sin factura).
- **PRUEBA** (solo directorio, `invoice-smoke-test`, §16): asunto `PRUEBA - Solicitud de factura OT-FAC-…`, primera
  línea del cuerpo `PRUEBA: no emitir factura`, una línea `TEST-SMOKE` × 1 a `Bs 1,00`, comprador CI `0000000` /
  `PRUEBA`, sin línea de correo del cliente, etiqueta de Resend `invoice_smoke_request`.
- **REENVÍO** (solo directorio, `invoice-resend --job`): misma referencia, asunto `REENVÍO - Solicitud de factura
OT-FAC-…`, primera línea del cuerpo `REENVÍO (misma solicitud, no emitir dos veces)`.
- **ANULACION** (solo directorio, `invoice-void`): asunto `ANULACION factura OT-FAC-…`; cuerpo `Referencia`,
  `Número de factura` (si se conoce), `Motivo: <code> - <label>` (catálogo del SIN 1–4, etiquetas POR CONFIRMAR con
  el proveedor), y el PDF original adjunto.
- Envío (Resend): desde `INVOICE_PROVIDER_FROM`, a `INVOICE_PROVIDER_EMAIL`, `reply_to` = remitente, cabecera
  `Idempotency-Key: ot-fac-<ref>-<request|void>-<n>`, nuestro propio `Message-ID: <ot-fac-<ref>.<random>@<domain of
INVOICE_PROVIDER_FROM>>`, etiqueta `category=invoice_request`. El Message-ID y el id del correo en Resend se guardan
  en el trabajo (primera solicitud, última solicitud/reenvío, anulación). Un envío reintentado reutiliza ambos, así
  que se entrega una sola vez.
- Las solicitudes se envían **a cualquier hora** (worker del outbox): la dirección del proveedor es configuración
  fija, la única excepción de correo saliente automático además de los códigos de inicio de sesión
  (docs/threat-model.es.md).

## 4. Códigos de producto y montos

| SKU del catálogo                       | Código del proveedor, plazo de 12 meses (nuevo **y** renovación) | Código del proveedor, plazo de 1 mes (plan mensual) |
| -------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------- |
| `workspace/ws-starter`                 | `GWS-START-ANUAL`                                                | `GWS-START-MO`                                      |
| `workspace/ws-standard`                | `GWS-STD-ANUAL`                                                  | `GWS-STD-MO`                                        |
| `workspace/ws-plus`                    | `GWS-PLUS-ANUAL`                                                 | `GWS-PLUS-MO`                                       |
| `workspace/ws-enterprise`              | `GWS-ENT-ANUAL`                                                  | `GWS-ENT-MO`                                        |
| línea de agregar usuarios (directorio) | `GWS-ADD-USR` (`INVOICE_ADD_USERS_PRODUCT_CODE`)                 | —                                                   |

- El código se busca por (tipo, SKU, plazo): 12 meses → el código anual, 1 mes → el código mensual, cualquier otro
  plazo → ninguno. Se puede sobrescribir con `INVOICE_PRODUCT_CODES_JSON` (se combina sobre los valores por
  defecto): clave `<type>/<sku>` para 12 meses (como antes), `<type>/<sku>@1` para 1 mes, p. ej.
  `{"workspace/ws-starter@1":"<CÓDIGO>"}`; cualquier otra clave es un error al arrancar. Los ids antiguos
  `<sku>-renewal` se asignan a su SKU base. Cualquier otro plazo o un SKU sin asignar → `needs_review`, tarea
  `no_provider_product_code`. Nunca se adivina.
- **Plan mensual, etapa 1** ([products.es.md](products.es.md)): cada mes pagado es su propio cobro y su propia
  factura — el primer mes al pagarse, cada renovación completada manualmente al pagarse — con una línea de código
  mensual. La regla de "sin factura" no cambia. Diferido a la etapa 2: facturar por ciclo mensual automático.
- `ws-plus` (`Business Plus seat`) y `ws-enterprise` (`Enterprise Plus seat`) existen en el catálogo pero no tienen
  entrada de precio en la tabla de ejemplo: siguen sin poder cotizarse (`price_not_configured`) hasta que el
  propietario cargue precios.
- Los montos salen solo del cobro pagado y de la instantánea de la cotización (nunca de la tabla de precios
  vigente): `Cantidad` = licencias (cantidad de la cotización) por el plazo de la línea (un año, o un mes en el plan mensual —
  una línea por el mes pagado; el texto de la solicitud no menciona el plazo fuera del código), precio unitario = monto cobrado /
  cantidad, subtotal = unitario × cantidad, total = monto del cobro. Sin tipo de cambio (la tabla de precios de
  producción está en BOB: `chargeCurrency: BOB`, precios unitarios en BOB, sin tipo de cambio) el precio de lista de
  la cotización × unidades facturables también debe ser igual al cobro. Todo lo que no cuadre exactamente al
  centavo → `needs_review`, tarea `amount_mismatch`. Solo la tabla de ejemplo ficticia
  (`config/prices.example.json`) convierte USD con tipo de cambio; ese total puede no dividirse entre el número de
  usuarios y entonces va a una persona.
- Código de descuento de un solo uso (la cotización tiene `original_amount_minor`; docs/runbooks/discount-codes.es.md):
  el cobro es el total fijo del código y la verificación del precio de lista usa el total original. Si ese total fijo
  no se divide exacto entre el número de usuarios, la solicitud lleva **dos ítems con el mismo código de producto**:
  base = ⌊total / usuarios⌋, r = total − base × usuarios; ítem 1 = usuarios − r al precio unitario base, ítem 2 = r a
  base + Bs 0,01 (p. ej. 3 usuarios, Bs 1.000,00 → `Cantidad: 2` × `Bs 333,33` + `Cantidad: 1` × `Bs 333,34`,
  `Total factura: Bs 1.000,00`). Las cantidades suman los usuarios y los subtotales suman el cobro exacto; un REENVÍO
  repite los mismos ítems. Sin código de descuento, un precio unitario no exacto sigue siendo `amount_mismatch`.
- **Agregar usuarios a mitad de plazo:** no existe un flujo de compra para agregar usuarios (`seats_now` es un caso
  humano sin prorrateo, docs/customer-accounts.es.md). La línea se admite de forma explícita: `pnpm board
invoice-add-users --charge <id> --quantity <n> --amount-bs <amount>` funciona solo para un cobro pagado verificado
  antes de que se enviara cualquier solicitud para él; `--amount-bs` debe ser exactamente igual al cobro y dividirse
  en un precio unitario exacto; la línea se vuelve a derivar del cobro. Un trabajo no enviado que espera revisión
  (p. ej. `no_provider_product_code`) se cancela y se reemplaza. **Pendiente:** hoy nada crea un cobro pagado para
  un caso `seats_now`; cuando exista, este comando lo facturará.

## 5. Respuestas del proveedor (Resend Inbound)

- La ruta `POST /webhooks/email/resend` existe solo con `INVOICE_INBOUND_ENABLED=true` y `RESEND_WEBHOOK_SECRET`
  (si no, 404). Cuerpo crudo con tope (`RESEND_WEBHOOK_MAX_BODY_BYTES`). Firma Svix: `svix-id`, `svix-timestamp`,
  `svix-signature` (lista `v1,<base64>`), HMAC-SHA256 sobre `${id}.${timestamp}.${rawBody}` con la clave base64
  que sigue a `whsec_`, comparación en tiempo constante, ±5 min. 401 si falla. Cada id de entrega verificado se
  guarda (`email_webhook_events`, único) y el id del correo recibido es único en `inbound_emails`: las repeticiones
  y los reintentos de Resend no tienen efecto. La ruta responde 200 de inmediato; el procesamiento es asíncrono
  (worker).
- `email.received`: `GET /emails/receiving/{id}` (remitente, asunto, texto, cabeceras, autenticación, adjuntos),
  luego `GET /emails/receiving/{email_id}/attachments/{id}` → `download_url`. Solo descarga URL https en el puerto
  por defecto, sin credenciales, cuyo host sea o termine en un sufijo permitido (`RESEND_DOWNLOAD_HOST_SUFFIXES`,
  por defecto `resend.app,resend.com`; se rechazan IP literales), sin nuestra clave de API, sin redirecciones, con
  tiempo límite y un tope estricto de 5 MB en streaming.
- **Remitente:** la dirección From (exactamente una, en minúsculas) debe estar en `INVOICE_INBOUND_ALLOWED_SENDERS`
  (por defecto: `INVOICE_PROVIDER_EMAIL`) **y** ese dominio debe estar autenticado (`INVOICE_INBOUND_REQUIRE_AUTH`,
  por defecto true): DMARC aprobado, o DKIM aprobado con un dominio de firma (`d=`) alineado con el dominio From. Un
  DKIM aprobado para otro dominio no se acepta (no prueba nada sobre la dirección From). Si no, la fila queda
  `rejected_sender` con solo el sha256 de la dirección, sin descargar nada y sin tarea.
- **Asociación:** (1) un Message-ID guardado en `In-Reply-To`/`References` (sin distinguir mayúsculas, corchetes
  normalizados); (2) `OT-FAC-XXXXXX` en el asunto; (3) en el cuerpo de texto. Varios candidatos, o un asunto o
  cuerpo que nombra otra referencia distinta de la asociada → `match_conflict`; nada → `unmatched`. En ambos casos:
  `needs_review` + una tarea agregada `invoice_inbound_unmatched` (sin pedido, sin datos personales). El directorio
  la encamina con `invoice-accept-inbound`.
- **PDF:** exactamente un adjunto que sea PDF (`application/pdf` o `.pdf`), tamaño declarado y real ≤ 5 MB, que
  empiece con `%PDF-`, termine con `%%EOF` y no tenga `/Encrypt`; se registra el sha256. Problemas → trabajo
  `needs_review` con `reply_without_pdf`, `multiple_pdfs`, `invalid_pdf`, `encrypted_pdf`, `pdf_too_large`. Un
  mensaje de error del proveedor (sin PDF) es simplemente `reply_without_pdf`.
- **Verificación de contenido:** en las cadenas de texto de los content streams (sin comprimir y FlateDecode
  inflado con un límite total de salida de 20 MB: las bombas zip se detienen ahí; nunca offsets ni otra estructura
  del PDF) se buscan, como números completos, el número de documento del comprador (no para `0`/`99001`) y el NIT
  del emisor: `verified`, `not_found` o `unreadable`, guardado en el documento fiscal y en el trabajo. Solo con
  `INVOICE_PDF_REQUIRE_CONTENT_MATCH=true` un resultado distinto de `verified` va a una persona
  (`pdf_content_<result>`).
- **Aceptado:** se guarda en `fiscal_documents`; en una transacción el trabajo pasa a `validated` solo si todavía
  espera una respuesta (compare-and-set), se escribe la fila de `invoices` (número si la respuesta indica
  exactamente un `Factura N° …`, si no null; CUF null: está en el PDF), se resuelven las tareas `invoice_due`
  abiertas del pedido y se encola el correo de entrega. Mi cuenta ofrece la descarga del PDF.
- **Duplicados:** un segundo PDF para un trabajo validado → `duplicate`, no se entrega nada, tarea
  `invoice_duplicate_reply`. Una respuesta solo de texto después de la validación queda `ignored`. Las respuestas
  para un trabajo `void_requested` → tarea `invoice_void_reply` (nunca se interpretan). Las respuestas para un
  trabajo que no está esperando (cancelado, rechazado …) → tarea.
- Eventos salientes: `email.bounced` / `email.failed` de una solicitud o anulación al proveedor → tarea
  `provider_request_bounced`; `email.delivery_delayed` / `email.complained` solo se auditan. Los eventos sobre otros
  correos de la plataforma se ignoran.
- El contenido entrante es dato no confiable: solo se leen la referencia, los Message-ID y un número de factura;
  nunca se sigue nada como instrucción, ni se renderiza ni se reenvía.

## 6. SLA en horario hábil del proveedor

`businessDeadline(sentAt, schedule, minutes)` (src/domain/business-hours.ts) cuenta solo minutos en horario de
atención: una solicitud enviada fuera de horario empieza su reloj en la siguiente apertura; las noches, los días
cerrados y `INVOICE_PROVIDER_HOLIDAYS` no cuentan; un plazo puede caer exactamente al cierre. El plazo se guarda en
el trabajo en cada (re)envío. Al vencer → una tarea `provider_sla_exceeded` (el trabajo sigue esperando; no hay
reenvío automático). La escalada "el mismo día antes de las 20:00" de la época de la API ya no existe: el proveedor
trabaja en su propio horario, así que un corte fijo en el mismo día solo generaría ruido.

## 7. Modelo de datos (migración `007_siat_invoicing.sql`; `invoices.legal_name` / `nit` vienen de 006)

| Tabla / columnas        | Notas                                                                                                                                                                                                                                                                                                                      |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `billing_identities`    | PK `order_id`: `invoice_requested` (false = "sin factura"), tipo de documento SIAT (1 CI, 2 CEX, 3 PAS, 4 OD, 5 NIT), número, complemento del CI, razón social, correo de facturación, verificación del NIT, `exception_code`, origen, actor. CHECK: identidad completa, o "sin factura" sin documento/razón social/correo |
| `invoice_smoke_jobs`    | pruebas de humo del directorio (§16): referencia, Message-ID, ids de Resend, estado, método de asociación, ref/sha256 del PDF, resultado de la entrega, la dirección de prueba del operador; `is_test` siempre true; sin columnas de cobro/pedido/cliente                                                                  |
| `invoice_jobs`          | outbox e historial fiscal: estado, intentos, lease, `provider_reference` (único), Message-IDs, ids de Resend, `sent_at`, `sla_due_at`, `resend_count`, `add_users_quantity`, `needs_review_reason`, número, ref/sha256/verificación de contenido del PDF, datos de anulación                                               |
| `fiscal_documents`      | `ref` (`fdoc_<uuid>`), solo `application/pdf`, ≤ 5 MiB, sha256, `content_check`, `is_test` (PDF de prueba de humo), `bytea`; solo inserción (trigger)                                                                                                                                                                      |
| `inbound_emails`        | una fila por correo recibido: id de Resend (único), id de svix (único), estado, motivo, trabajo asociado **o** trabajo de prueba de humo, sha256 del adjunto, ref del documento fiscal; dirección del remitente solo si está permitida (si no, sha256); asunto ≤ 200 caracteres; **sin cuerpo**                            |
| `email_webhook_events`  | cada id de entrega de webhook verificado (protección contra repeticiones), se conserva 7 días                                                                                                                                                                                                                              |
| `invoices` (+ columnas) | `status` (validated, voided, rejected), proveedor, `provider_ref` (= referencia OT-FAC), `pdf_sha256`, fecha de validación/anulación, motivo/caso de anulación, `job_id`. El CHECK de 005 se amplía: número + CUF, **o** trabajo + PDF                                                                                     |
| `outbox.invoice_job_id` | el correo de entrega (y el aviso de anulación) de un trabajo; el destinatario se resuelve en la entrega, nunca se guarda en el outbox                                                                                                                                                                                      |

## 8. Puertos y adaptadores

`src/ports/invoicing.ts`: `InvoicingProvider { submit(request) → submitted | transient_error | rejected,
requestVoid(...), verifyNit?, health() }`; `InboundEmailSource { getEmail, downloadAttachment }`;
`EmailWebhookVerifier`.

| Adaptador             | Comportamiento                                                                                                              |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `none`                | falla cerrado → tarea humana `invoice_due` como antes                                                                       |
| `email`               | `EmailInvoicingProvider` sobre `ResendEmailSender` (remitente propio, reply_to, cabeceras, clave de idempotencia)           |
| `mock`                | registra las solicitudes en memoria (pruebas/desarrollo), mismo comportamiento de idempotencia; **rechazado en producción** |
| `ResendInboundClient` | correos recibidos + adjuntos (fetch inyectado, URL base configurable, protección SSRF, tope de tamaño, tiempos límite)      |
| `SvixWebhookVerifier` | firmas de los webhooks de Resend, sin dependencias                                                                          |

Se eliminaron el adaptador genérico HTTP/JSON, el documento XML, el borrador del modelo tributario (v2/v3), el
sondeo de contingencia y el corte del mismo día del diseño basado en API: el proveedor calcula la factura y la
plataforma solo verifica los montos que puede probar.

## 9. Configuración

| Variable                            | Valor por defecto                      | Significado                                                                                 |
| ----------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------- |
| `INVOICING_ENABLED`                 | `false`                                | los pagos crean trabajos de facturación (requiere un proveedor y la config. del emisor)     |
| `INVOICING_PROVIDER`                | `none`                                 | `none`, `email`, `mock` (nunca en producción)                                               |
| `INVOICE_PROVIDER_EMAIL`            | —                                      | dirección del proveedor; obligatoria para `email`                                           |
| `INVOICE_PROVIDER_FROM`             | —                                      | nuestro remitente `Name <address>`; obligatorio para `email`; dominio del Message-ID        |
| `RESEND_API_KEY`                    | —                                      | ya existente; obligatoria para `email` y para la recepción                                  |
| `RESEND_WEBHOOK_SECRET`             | —                                      | `whsec_…`; obligatorio para `email` y para la recepción; nunca se registra en logs          |
| `INVOICE_ISSUER_CONFIG_JSON`        | —                                      | `{nit, legalName, tradeName?}`; obligatorio solo cuando está activada                       |
| `INVOICE_PRODUCT_CODES_JSON`        | —                                      | sobrescritura de códigos de producto (`<type>/<sku>`, `<type>/<sku>@1`)                     |
| `INVOICE_ADD_USERS_PRODUCT_CODE`    | `GWS-ADD-USR`                          | código de la línea de agregar usuarios                                                      |
| `INVOICE_REQUIRE_BILLING_IDENTITY`  | `true`                                 | `issue_charge` se niega hasta que se registre la identidad o "sin factura"                  |
| `INVOICE_EMAIL_DIRECT_SEND`         | `false`                                | `false`: espera la aprobación del directorio; producción usa `true` (automático)            |
| `INVOICE_PROVIDER_BUSINESS_HOURS`   | `mon-fri 08:00-18:00; sat 08:00-16:00` | formato estricto; los días no listados están cerrados                                       |
| `INVOICE_PROVIDER_TIMEZONE`         | `America/La_Paz`                       | zona IANA                                                                                   |
| `INVOICE_PROVIDER_HOLIDAYS`         | —                                      | `YYYY-MM-DD,…` cerrado todo el día                                                          |
| `INVOICE_PROVIDER_SLA_MINUTES`      | `120`                                  | minutos hábiles para una respuesta                                                          |
| `INVOICE_MAX_ATTEMPTS`              | `8`                                    | fallos transitorios de envío antes de una tarea                                             |
| `INVOICE_WORKER_INTERVAL_SECONDS`   | `60`                                   | intervalo de barrido (también se activa tras pagos y webhooks)                              |
| `INVOICE_INBOUND_ENABLED`           | `false`                                | la ruta existe solo si es true y el secreto está definido (con cualquier INVOICING_ENABLED) |
| `INVOICE_INBOUND_ALLOWED_SENDERS`   | `INVOICE_PROVIDER_EMAIL`               | lista separada por comas de remitentes de respuestas                                        |
| `INVOICE_INBOUND_REQUIRE_AUTH`      | `true`                                 | DMARC o DKIM alineado deben aprobarse                                                       |
| `INVOICE_PDF_REQUIRE_CONTENT_MATCH` | `false`                                | `true`: la verificación de contenido debe ser `verified`                                    |
| `RESEND_WEBHOOK_MAX_BODY_BYTES`     | `262144`                               | tope del cuerpo del webhook                                                                 |
| `RESEND_API_BASE_URL`               | `https://api.resend.com`               | para pruebas                                                                                |
| `RESEND_DOWNLOAD_HOST_SUFFIXES`     | `resend.app,resend.com`                | hosts permitidos para descargar adjuntos                                                    |

Combinaciones válidas: `INVOICING_PROVIDER=email` (+ sus direcciones, la clave de Resend y el secreto del webhook)
e `INVOICE_INBOUND_ENABLED=true` funcionan con `INVOICING_ENABLED=false` y **sin** `INVOICE_ISSUER_CONFIG_JSON`
(prueba de humo antes de la puesta en marcha); los datos del emisor solo se exigen con `INVOICING_ENABLED=true`.
Mientras la facturación esté apagada, una respuesta real (no de prueba) del proveedor no tiene trabajo con el cual
asociarse y queda como fila entrante `unmatched` para revisión.

Los errores nombran solo variables (y claves JSON), nunca valores. El log `listening` del arranque lleva solo
booleanos (`invoicing`, `invoicingEmailProvider`, `invoiceInbound`).

## 10. Reglas del SIN implementadas

| Regla                                                                            | Dónde                                                                                                                                                                                          |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sin NIT y sin razón social → sin factura ("sin factura", regla del propietario)  | `normalizeBillingIdentity` (`invoiceRequested: false` explícito), `enqueueInvoiceInTx` → `not_requested`                                                                                       |
| Entidad extranjera sin registro: `99001` con OD (POR CONFIRMAR)                  | `FOREIGN_UNREGISTERED_*`                                                                                                                                                                       |
| `99002` / `99003` nunca se usan                                                  | validación de dominio + check en la BD                                                                                                                                                         |
| NIT inválido → `codigoExcepcion = 1` solo después de que una persona lo confirme | `pnpm board invoice-nit-exception` (el proveedor por correo no ofrece verificación de NIT)                                                                                                     |
| Plazo de anulación: hasta el 5.º día hábil del mes siguiente a la emisión        | `voidDeadlineDay` (no cuenta feriados: rechaza antes de lo que exige la ley, nunca después); el día de emisión usado es el día de la **solicitud**, nunca posterior a la emisión del proveedor |

## 11. Modos de fallo

| Situación                                         | Resultado                                                                                                  |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Facturación desactivada / no configurada          | tarea `invoice_due` al pagar (vía manual)                                                                  |
| Sin código de producto / plazo distinto de 12 o 1 | `needs_review`, tarea `no_provider_product_code` (no se envía nada)                                        |
| Los montos no cuadran                             | `needs_review`, tarea `amount_mismatch` (no se envía nada)                                                 |
| Resend caído / 429 / 5xx                          | reintento con la misma clave y Message-ID; al máximo → tarea                                               |
| Resend rechaza (4xx)                              | `rejected`, tarea `invoice_rejected:provider_refused:http_<n>`                                             |
| Solicitud rebotada                                | tarea `provider_request_bounced`                                                                           |
| Sin respuesta dentro del SLA                      | una tarea `provider_sla_exceeded`; sin reenvío automático                                                  |
| Respuesta sin PDF / inválido / varios PDF         | `needs_review` con el código de motivo                                                                     |
| Respuesta sin asociar / en conflicto              | entrante `needs_review`, tarea agregada                                                                    |
| Remitente suplantado / no autenticado             | `rejected_sender` (solo hash), sin tarea                                                                   |
| Segundo PDF después de la validación              | `duplicate`, sin entrega, tarea                                                                            |
| Servicio de recepción caído / URL firmada vencida | se reintenta con espera (≤ 6 intentos), luego `needs_review`                                               |
| Caída del worker a mitad del envío                | el lease vence; la siguiente toma reenvía con la misma clave (se entrega una vez)                          |
| Resultado del envío desconocido (timeout, 5xx)    | se marca; los reintentos automáticos reutilizan la clave; después de ~23 h solo `invoice-resend` (REENVÍO) |

## 12. Runbook (CLI del directorio)

```bash
pnpm board invoice-health                                       # proveedor + recepción + conteos
pnpm board invoice-jobs [--status sent_to_provider]             # referencia, estado, sla_due_at (sin datos del comprador); sin --status también los pedidos "sin factura"
pnpm board invoice-run                                          # una pasada del worker
pnpm board invoice-retry <jobId>                                # reanuda un trabajo no enviado escalado tras el máximo de intentos
pnpm board invoice-resend --job <jobId>                         # REENVÍO, misma referencia
pnpm board invoice-inbound [--status needs_review|all]          # respuestas recibidas (ids, estado, motivo)
pnpm board invoice-accept-inbound --inbound <id> --job <jobId>  # encamina una respuesta que necesitaba revisión
pnpm board invoice-void --job <jobId> --reason <1-4> --case <caseId>
pnpm board invoice-void-confirm --job <jobId>                   # después de leer la respuesta del proveedor
pnpm board invoice-reissue <chargeId> --case <caseId> [--doc-type … --doc-number … --legal-name …]
pnpm board invoice-request-late --order <orderId> --case <caseId> --doc-type … --doc-number … --legal-name … [--complement …] [--email …]
pnpm board invoice-add-users --charge <chargeId> --quantity <n> --amount-bs <amount>
pnpm board invoice-nit-exception <orderId>
pnpm board record-invoice <orderId> <siat> <cuf> [--pdf-ref <key>]   # vía manual
pnpm board approve-draft <messageId>                            # correos al cliente en modo de aprobación
pnpm board invoice-smoke-test --customer-email <your address>   # §16: solicitud PRUEBA, circuito real de ida y vuelta
pnpm board invoice-smoke-status --job <smokeJobId>              # §16: estado, asociación, verificaciones, sha256, entrega
```

`record-invoice` cancela un trabajo que nunca llegó al proveedor, un trabajo en `needs_review` o un trabajo enviado
cuyo SLA se superó (confirma antes con el proveedor que no emitió la factura); se niega mientras una solicitud
espera dentro de su SLA, mientras se sigue reintentando un envío con resultado desconocido o cuando ya existe un
documento.

Un envío cuyo resultado es desconocido (timeout, error de red o 5xx después de que el servicio de correo pudo
haberlo aceptado) se marca en el trabajo (`send_outcome_unknown_at`). Los reintentos automáticos reutilizan la
misma clave de idempotencia, que el servicio de correo respeta durante unas 24 h; después de ~23 h se rechaza
`invoice-retry` y la única forma de repetir es `invoice-resend` (REENVÍO, misma referencia, "no emitir dos
veces").

## 13. Agentes y MCP

| Herramienta           | Roles                           | Capacidad       | Notas                                                                                     |
| --------------------- | ------------------------------- | --------------- | ----------------------------------------------------------------------------------------- |
| `get_billing_details` | attention, web_attention, sales | `billing:read`  | valores enmascarados o `sin_factura`, `required`, propuesta desde el registro del cliente |
| `set_billing_details` | attention, web_attention, sales | `billing:write` | identidad, o `invoice_requested=false`; bloqueada después del QR (caso)                   |

`invoice:issue` e `invoice:void` son capacidades prohibidas (verificado por pruebas); ningún nombre de herramienta
puede contener `void`/`anul`/`issue_invoice`. El reenvío, la anulación, la aceptación de respuestas entrantes y
agregar usuarios existen solo en la CLI del directorio.

## 14. Auditoría, privacidad, retención

- Auditoría (`audit_log`, herramienta `invoice:<event>`): `sent_to_provider`, `failed_retryable`, `rejected`,
  `needs_review`, `escalated`, `validated`, `resent`, `void_requested`, `voided`, `inbound_accepted`,
  `provider_email_event`, `reissue_requested`, `add_users_requested`, `cancelled`, … con ids de trabajo y de cobro y
  un código de motivo; nunca NIT/CI, nombres, direcciones de correo, asuntos ni montos.
- Analítica (lista permitida): `invoice_issued {product_type}`, `invoice_failed {product_type, reason}` con motivo
  `rejected | needs_review | max_attempts | provider_sla_exceeded`, `invoice_not_requested {product_type}` (un
  pedido "sin factura" pagado, emitido una vez por la ruta de pago).
- El proveedor recibe, por solicitud, el tipo/número de documento del comprador, la razón social y el correo de
  facturación del cliente (PRIVACY.es.md). `inbound_emails` no guarda datos de clientes por diseño (sin cuerpo); las
  filas no aceptadas se borran a los 180 días, los ids de entrega de webhooks a los 7 días. Los registros fiscales
  (identidad de facturación, facturas, trabajos, PDF) se conservan al borrar datos; se elimina el correo de
  facturación de la identidad de facturación.

## 15. Lista de verificación para la puesta en marcha (operador)

1. Acordar con el proveedor: el formato de solicitud anterior (una factura por `Referencia`; un `REENVÍO` es la
   misma solicitud; las respuestas mantienen la referencia en el asunto y adjuntan exactamente un PDF), el horario
   hábil/feriados, el SLA, el tipo de documento `99001`, las etiquetas de los motivos de anulación, cómo se
   confirman las anulaciones y que una solicitud `PRUEBA` nunca se emite (prueba de humo, §16).
2. DNS de un subdominio dedicado (p. ej. `facturas.<your-domain>`): agrégalo como dominio de **envío** en Resend
   (SPF, DKIM y los registros de return-path que muestra Resend) y como dominio de **recepción** (el registro MX que
   muestra Resend). Agrega un registro DMARC para el subdominio. Los valores salen del panel de Resend; ninguno está
   en este repositorio.
3. Crear el webhook de Resend hacia `https://<your-platform-host>/webhooks/email/resend` con `email.received`,
   `email.bounced`, `email.failed`, `email.delivery_delayed`; guardar su secreto `whsec_…` como
   `RESEND_WEBHOOK_SECRET` en el gestor de secretos.
4. Definir `INVOICE_PROVIDER_EMAIL`, `INVOICE_PROVIDER_FROM` (en el subdominio), `INVOICE_ISSUER_CONFIG_JSON` y,
   opcionalmente, `INVOICE_INBOUND_ALLOWED_SENDERS`, `INVOICE_PROVIDER_HOLIDAYS`; mantener
   `INVOICE_INBOUND_REQUIRE_AUTH=true`.
5. Encender primero `INVOICING_PROVIDER=email` e `INVOICE_INBOUND_ENABLED=true` con `INVOICING_ENABLED=false` (los
   datos del emisor todavía no hacen falta) y ejecutar la prueba de humo (§16); revisar `pnpm board invoice-health`.
6. Cargar precios para cualquier SKU que se vaya a vender (`ws-plus`, `ws-enterprise` no se pueden cotizar hasta
   entonces).
7. Definir `INVOICE_EMAIL_DIRECT_SEND=true` (decisión del propietario: entrega automática al cliente; el valor por
   defecto del código, `false`, mantiene la aprobación del directorio) y decidir `INVOICE_PDF_REQUIRE_CONTENT_MATCH`;
   luego `INVOICING_ENABLED=true`.

## 16. Prueba de humo en producción (solo directorio, sin cobro)

Un circuito real de ida y vuelta con el proveedor **antes** de activar la facturación y antes de que existan los
datos del emisor. No toca ningún cobro, pedido, cliente ni fila de `invoices`: los trabajos de prueba de humo viven
en su propia tabla (`invoice_smoke_jobs`).

Entorno necesario (valores de producción desde el gestor de secretos; nada más de facturación):

```bash
INVOICING_PROVIDER=email
INVOICE_PROVIDER_EMAIL=<provider address>
INVOICE_PROVIDER_FROM="Facturación <facturacion@<subdomain>>"
RESEND_API_KEY=…            # ya existente
RESEND_WEBHOOK_SECRET=whsec_…
INVOICE_INBOUND_ENABLED=true
# INVOICING_ENABLED sigue en false; INVOICE_ISSUER_CONFIG_JSON puede quedar sin definir.
```

Procedimiento:

1. Desplegar con las variables anteriores (la ruta del webhook `POST /webhooks/email/resend` existe; el worker
   procesa las respuestas cada `INVOICE_WORKER_INTERVAL_SECONDS`).
2. `pnpm board invoice-smoke-test --customer-email <tu propia dirección de prueba>`: crea el trabajo de prueba de
   humo y envía, a través del adaptador de correo real (Message-ID, clave de idempotencia `ot-fac-<ref>-smoke-0`),
   la solicitud `PRUEBA` (§3) a `INVOICE_PROVIDER_EMAIL`. Imprime solo `jobId`, `reference` (`OT-FAC-XXXXXX`),
   `resendEmailId` y `status` (`send_failed` + motivo si Resend la rechazó; ejecuta el comando de nuevo para un
   trabajo nuevo).
3. Pedir al proveedor que responda el correo con un PDF de prueba (nunca una factura real).
4. La respuesta pasa por la misma ruta de recepción que una real: firma Svix, lista de remitentes permitidos +
   DMARC o DKIM alineado, asociación (Message-ID → asunto → cuerpo), validación del PDF (un PDF, ≤ 5 MB,
   `%PDF-`/`%%EOF`, sin cifrar). La verificación de contenido contra comprador/emisor se omite en una prueba.
   Aceptado: el PDF se guarda en `fiscal_documents` con `is_test = true`, el trabajo de prueba de humo pasa a
   `validated` (compare-and-set) y el PDF se envía por correo (etiqueta de Resend `invoice_smoke`) **solo** al
   `--customer-email` guardado en el trabajo. Sin fila de facturas, sin cambios en cliente ni pedido, sin correo de
   entrega al cliente. Un segundo PDF es `duplicate` (no se entrega; tarea `invoice_smoke_duplicate_reply`); una
   respuesta sin PDF o con un PDF inválido deja el trabajo de prueba de humo en `needs_review` (una respuesta válida
   posterior todavía lo valida); un rebote de la solicitud se registra en el trabajo de prueba de humo.
5. `pnpm board invoice-smoke-status --job <jobId>`: `status`, `matchMethod` (`header`/`subject`/`body`), `pdfCheck`
   (`ok` o el motivo), `contentCheck: skipped_for_test`, `sha256`, `delivered` (sin direcciones).

## 17. "Sin factura" (regla del propietario)

El cliente puede dejar en blanco el NIT/CI **y** la razón social: entonces no se solicita factura.

- Tres estados por pedido: sin fila en `billing_identities` (no se registró nada: `issue_charge` se niega con
  `datos_facturacion_faltantes`, los agentes deben preguntar), una identidad completa, o
  `invoice_requested = false`. Solo uno de número y razón social → `datos_facturacion_incompletos`. "Sin factura"
  nunca se deduce solo de campos en blanco: MCP necesita `invoice_requested=false` de forma explícita; el
  formulario del portal lo registra cuando su grupo de campos de facturación (que indica "Si no nos das NIT y razón
  social, queda en blanco.") se envía con ambos campos en blanco. No se guarda correo de facturación para "sin
  factura".
- Un correo de facturación con NIT y razón social en blanco se rechaza (`datos_facturacion_incompletos`): muestra
  que el cliente quiere una factura. Con `INVOICE_REQUIRE_BILLING_IDENTITY=false` (modo heredado) un formulario del
  portal en blanco no registra nada (el pedido mantiene la ruta de trabajo / tarea humana).
- Protecciones del directorio: `invoice-reissue` sin los flags de facturación e `invoice-add-users` rechazan un
  pedido "sin factura" (usa `invoice-request-late`); `invoice-accept-inbound` rechaza una respuesta que pertenece a
  una prueba de humo.
- Al pagar: `not_requested` (ni trabajo ni tarea, no se envía nada), analítica `invoice_not_requested`. El
  comprobante no guarda una instantánea de razón social/NIT. Mi cuenta muestra "Factura en blanco (no se proporcionó NIT
  ni razón social)" en el comprobante del pedido y en la suscripción. `get_order` (MCP) devuelve
  `invoice_choice: sin_factura`; `pnpm board invoice-jobs` lista los pedidos "sin factura".
- Después del QR los agentes no pueden cambiar la elección (se abre un caso de facturación, como para cualquier
  cambio).
- El cliente pide la factura después de pagar: una persona abre/usa un caso de facturación y ejecuta
  `pnpm board invoice-request-late --order <id> --case <caseId> --doc-type … --doc-number … --legal-name …`. La
  identidad se completa (origen `board`) y la factura se inicia mediante `enqueueInvoice` (un trabajo, o la tarea
  humana cuando la facturación está apagada). Solo para un pedido "sin factura" cuyo cobro todavía no tiene trabajo
  de facturación; si todavía es posible una factura tardía para ese periodo lo decide la persona.
- Privacidad: la elección "sin factura" forma parte de la identidad de facturación (la exportación incluye
  `invoiceRequested`); no se recoge ningún identificador tributario para ese pedido.
