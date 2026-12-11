# Venta automática (camino feliz)

[English](automatic-sale.md) · [Español](automatic-sale.es.md)

Decisión del dueño: cuando un cliente paga y el saldo del proveedor reseller cubre el pedido, la venta se
completa sin personas y sin CLI — `charge.paid` verificado de Kaia Pay → pedido pagado → control de saldo →
pedido al proveedor reseller → solicitud de factura al proveedor → servicio activo → cliente notificado. Sin
saldo, el pedido espera en `awaiting_balance` la liberación de finanzas
([reseller-provider-balance.es.md](reseller-provider-balance.es.md)); todo caso fuera del camino feliz (topes,
retenciones para revisión, discrepancias, fallas) sigue yendo a personas.

## 1. Aviso de "licencia activa": una sola ruta compartida

Todo pedido del producto controlado (`workspace`, `OT_RC_ENABLED=true`) que pasa a `active` recibe el aviso,
tanto si se activó **inmediatamente después del pago** como por la **liberación de finanzas**: ambas rutas
ejecutan `FulfillmentService.provisionClaimed`, y el servicio de liberación ya no envía nada por su cuenta.

```text
provisioning → active  (una transacción)
  ├─ resultado del aprovisionamiento, lead ganado, pedido active
  └─ fila order_notices (pedido, 'license_active')   ← única por pedido: existe si y solo si la activación se confirmó
después del commit
  ├─ accounts.onOrderActive (suscripción active, correo del administrador confirmado registrado)
  └─ LicenseActiveNotifier.afterActive → reclama la fila (lease) →
       correo "Tu licencia ya está activa"   (clave de idempotencia license-active-<orderId>)
       hook de WhatsApp (plantilla LICENSE_ACTIVE_WA_TEMPLATE, como máximo una vez)
barrido (cada 5 min con el mantenimiento del proveedor reseller, y `pnpm rc:sla-check`) → filas que quedaron pendientes
```

- **Exactamente una vez.** La fila se escribe en la transacción de la activación (migración
  `010_order_notices.sql`, UNIQUE `(order_id, kind)`): un segundo `advance`, un `charge.paid` reenviado o una
  segunda ejecución de la liberación no pueden crear otra (el pedido ya está `active` y el insert es
  `ON CONFLICT DO NOTHING`). El procesamiento reclama la fila de forma atómica (`FOR UPDATE SKIP LOCKED` + token
  de lease), así que las llamadas concurrentes posteriores al commit y los barridos en varias réplicas no envían
  nada dos veces.
- **Correo** a la dirección registrada del cliente: el correo de contacto confirmado para la compra antes del QR
  (`set_contact_details`); si no, los contactos de correo de la cuenta (primero los verificados); si no, el handle de
  correo del lead; y solo como último recurso una dirección del dominio nuevo del pedido (p. ej. el correo del
  administrador confirmado para el aprovisionamiento, un buzón que no existe hasta que el cliente lo crea), con la
  clave de idempotencia del servicio de correo `license-active-<orderId>`: un reintento tras una caída entre
  "enviado" y "registrado" se entrega una sola vez. Las fallas transitorias se reintentan con espera creciente
  (1, 2, 4, 8 … min, ≤ 1 h) hasta 5 intentos; después la fila queda `failed` y una tarea `escalation` del
  directorio (`license_active_notice_failed`) avisa a una persona. No tener dirección registrada, o no tener
  proveedor de correo configurado, es definitivo (`no_customer_email`, `email_not_configured`; se registra).
- **WhatsApp** como máximo una vez: el paso se marca `in_progress` antes de la llamada; una caída a mitad del
  envío se registra como `interrupted` y nunca se repite (WhatsApp no tiene clave de idempotencia; un duplicado es
  peor que una omisión — el correo igual sale).
- **Nunca bloquea la activación.** Todo corre después del commit y nunca lanza excepciones; una caída después
  del commit deja la fila `pending` para el barrido.
- La fila guarda solo ids, códigos de motivo y marcas de tiempo (ni dirección, ni nombre, ni texto). Con
  `OT_RC_ENABLED=false` nada cambia (sin notificador, sin filas).

### Activaciones estancadas (caída entre el commit del pago y `advance`)

El worker de pagos ejecuta `advance` después de su commit. Si el proceso muere entre ambos, el pedido quedaría
en `paid` (datos confirmados) o `data_confirmed` sin nadie que lo mueva. Cada 5 minutos (con la sincronización
de cuentas) `FulfillmentService.resumeStalled` vuelve a ejecutar `advance` para esos pedidos con más de 10
minutos de antigüedad. Repetirlo es seguro: las transiciones son compare-and-set, el control vuelve a leer el
saldo en vivo bajo su bloqueo y la fila `rc_order_attempt` es única por pedido. Los pedidos en `provisioning`
(puede haber ocurrido una llamada al proveedor reseller) y los pedidos retenidos nunca se tocan.

### Las renovaciones siempre las completa una persona

Una **renovación** pagada de workspace (anual o mensual, por `create_quote` genérico o por "Mi cuenta") nunca
llega a la reserva de saldo ni al proveedor reseller: la llamada de alta de pedido del proveedor nunca debe usarse
para renovar y todavía no hay una llamada de renovación integrada. El control está en la capa de aplicación
(`FulfillmentService.requiresManualRenewal`, según `lifecycle.manualRenewal` del plugin):

- **En la transacción del pago** el pedido pasa `paid → awaiting_human` (`renewal_requires_manual`) con UNA
  tarea `account_review` (motivo `renewal_requires_manual`, referencias pedido/lead/cotización). Cualquier
  reserva del pedido se libera (fila `reservation_release` del libro, detalle `held:renewal_requires_manual`) en
  lugar de fijarse, y su control deja de contar para el tope diario. El trabajo de factura escrito en la misma
  transacción se mantiene; el cliente igual recibe `payment_confirmed`; el paso de cuenta registra
  `held_for_review` (la suscripción no cambia).
- **`advance`** (confirmación de datos, el barrido de estancados) y la **ejecución de liberación de finanzas**
  (`awaiting_balance`) aplican la misma retención a renovaciones pagadas antes de que existiera este control
  (`held: renewal_requires_manual` en el resultado; las reservas fijadas se liberan). Defensa en profundidad: el
  adaptador del proveedor reseller rechaza `operation=renewal` (`renewal_requires_manual`) y un plazo ausente
  (`rc_term_missing`) sin ninguna llamada al proveedor.

Cierre manual: renovar la suscripción en el panel del proveedor reseller por el plazo y los usuarios del pedido,
luego `pnpm board subscription-apply-order <orderId>`, que extiende la suscripción por el plazo del pedido (desde
el vencimiento actual, o desde el pago si ya venció) y registra el pedido como su última renovación; avisar al
cliente y resolver la tarea. El pedido queda en `awaiting_human` como registro del paso manual.

## 2. WhatsApp `service_activated`

Consulta [whatsapp.es.md §4](whatsapp.es.md). `LICENSE_ACTIVE_WA_TEMPLATE` (vacía = apagado) nombra una
plantilla UTILITY, idioma `WHATSAPP_TEMPLATE_LANGUAGE`, cuerpo `{{1}}` nombre del cliente (razón social de
facturación del pedido → nombre legal del cliente → nombre del lead → `cliente`), `{{2}}` dominio, `{{3}}` título
del plan, `{{4}}` cantidad de usuarios. Se envía mediante `MessagingService.send` → política de envío
(`license_active` es una plantilla del sistema: `never` salvo que el pedido esté `active`; `auto` en un hilo
iniciado por el cliente o con consentimiento transaccional; si no, un borrador para el directorio) → outbox →
`WhatsAppOutbound`, solo a un lead cuyo canal de contacto es WhatsApp. No hace nada mientras la variable no esté
definida o WhatsApp Manager no reporte la plantilla **APPROVED** en la categoría **UTILITY** para ese idioma
(`GET /{WABA_ID}/message_templates?name=…&fields=name,status,category,language`, en caché 10 min, falla cerrada
ante cualquier error; se vuelve a verificar en la entrega).

## 3. Recorrido de punta a punta

Configuración de producción supuesta para "automático": `PAYMENT_PROVIDER=kaia-pay` con el secreto del webhook,
`OT_RC_ENABLED=true` con credenciales, proxy, mapa de planes e id de cliente, `INVOICING_ENABLED=true` con
`INVOICING_PROVIDER=email`, códigos de proveedor/emisor/producto, `INVOICE_INBOUND_ENABLED=true`,
`INVOICE_EMAIL_DIRECT_SEND=true`, Resend configurado, WhatsApp habilitado con plantillas aprobadas.

| #   | Paso                                                                                                                                 | Dónde                                                                                           | ¿Automático con la configuración de producción?                                                                                                                                             | Se necesita una persona / CLI / el directorio cuando                                                                                                                                                                                                                                 |
| --- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Webhook de Kaia Pay: HMAC sobre `{t}.{raw body}`, tolerancia de 5 min, deduplicación por id, 200 rápido                              | `PaymentEventService.ingest`, `payment_events`                                                  | Sí (el worker se activa por evento y cada 30 s)                                                                                                                                             | Nunca en el camino feliz; no verificable → 401                                                                                                                                                                                                                                       |
| 2   | Cobro pagado: monto/moneda exactos, asiento `payment_received`, pedido `paid`, reserva fijada                                        | `PaymentEventService.onPaid` (una transacción)                                                  | Sí                                                                                                                                                                                          | Discrepancia, cobro desconocido, pago tardío → tarea `payment_review`; un evento reenviado es idempotente; un pago adicional REAL → asiento `extra_payment_received` (devolución pendiente), caso `refund_request` para el directorio, un correo al cliente (ver debajo de la tabla) |
| 3   | Factura encolada en la misma transacción (o nada con "sin factura")                                                                  | `enqueueInvoiceInTx`                                                                            | Sí (fila `invoice_jobs`)                                                                                                                                                                    | `INVOICING_ENABLED=false` → tarea `invoice_due` (factura manual, `pnpm board record-invoice`)                                                                                                                                                                                        |
| 4   | Cliente + suscripción (pendiente) a partir del pedido pagado                                                                         | `AccountService.applyPaidOrder` después del commit + `accounts.sync` cada 5 min                 | Sí                                                                                                                                                                                          | La primera compra de un cliente siempre abre una tarea `account_review` `customer_billing_data_missing` (no bloquea; ver §4 C)                                                                                                                                                       |
| 5   | Mensaje `payment_confirmed`                                                                                                          | `PaymentEventService.afterPaid` → `MessagingService.send`                                       | Leads de WhatsApp con un hilo iniciado por el cliente (o consentimiento transaccional): sí, plantilla de utilidad                                                                           | Sin hilo/consentimiento → borrador para el directorio; leads web/de correo: por correo al correo de contacto confirmado del pedido (`sent` solo si el proveedor de correo lo aceptó; si no, `failed`, ver §4 A)                                                                      |
| 6   | Precondición de confirmación de datos (dominio + correo del administrador, leídos de vuelta)                                         | `confirm_provisioning_data` (agente de ventas / web por MCP)                                    | Sí — lo hace el agente antes o después del pago, sin personas                                                                                                                               | Las renovaciones quedan retenidas para una persona al pagar (ver §1, §4 B)                                                                                                                                                                                                           |
| 7   | Control de saldo: saldo en vivo − otras reservas, topes en USD × tipo de cambio, fila contra doble compra                            | `RcBalanceService.claimActivation`                                                              | Sí                                                                                                                                                                                          | No cubierto / ilegible → `awaiting_balance` (liberación de finanzas); por encima de los topes / el intento ya existe → `awaiting_human`                                                                                                                                              |
| 8   | Pedido al proveedor reseller (`add`, `auto-renew=false`), libro mayor, reserva consumida                                             | aprovisionador de workspace → `HttpResellerProviderClient`, `onProvisionedIn`                   | Sí                                                                                                                                                                                          | El proveedor rechaza / no responde a tiempo → `failed` + tarea `provisioning_failure`; renovación automática ACTIVA → tarea `escalation`                                                                                                                                             |
| 9   | Pedido `active` + fila `order_notices` (misma transacción)                                                                           | `FulfillmentService.provisionClaimed`                                                           | Sí (**nuevo**)                                                                                                                                                                              | —                                                                                                                                                                                                                                                                                    |
| 10  | Suscripción `active`, correo del administrador confirmado guardado                                                                   | `AccountService.onOrderActive` después del commit + barrido                                     | Sí                                                                                                                                                                                          | —                                                                                                                                                                                                                                                                                    |
| 11  | Correo de licencia activa al cliente                                                                                                 | `LicenseActiveNotifier` después del commit + barrido cada 5 min                                 | Sí (**nuevo** para la ruta inmediata; antes de este cambio solo lo enviaba la ruta de liberación)                                                                                           | Sin correo registrado / proveedor sin configurar → se registra; 5 intentos fallidos → tarea `escalation`                                                                                                                                                                             |
| 12  | WhatsApp de licencia activa (`service_activated`)                                                                                    | `WhatsAppLicenseActiveHook` → política de envío → outbox → `WhatsAppOutbound`                   | Sí cuando `LICENSE_ACTIVE_WA_TEMPLATE` está definida, Meta la reporta APPROVED/UTILITY y el lead está en WhatsApp con un hilo del cliente o consentimiento (**nuevo**; antes no hacía nada) | Sin hilo/consentimiento → borrador para el directorio; no aprobada / sin definir → se omite                                                                                                                                                                                          |
| 13  | Correo de solicitud de factura al proveedor (formato fijo, una sola dirección configurada, a cualquier hora)                         | worker de `InvoiceIssuanceService` (se activa después del commit, cada 60 s)                    | Sí                                                                                                                                                                                          | Sin código de producto para el SKU, montos que no cuadran, sin identidad de facturación → `needs_review` / `invoice_due`; SLA del proveedor excedido → `invoice_due`                                                                                                                 |
| 14  | Respuesta del proveedor (PDF) vía Resend Inbound (verificada con Svix), autenticación del remitente, coincidencia, controles del PDF | `POST /webhooks/email/resend` → `InvoiceInboundService`                                         | Sí                                                                                                                                                                                          | Sin coincidencia, sin PDF o varios, remitente no autenticado, rebote → `invoice_due`                                                                                                                                                                                                 |
| 15  | Correo de entrega de la factura al cliente (PDF adjunto)                                                                             | outbox `invoice_delivery` → `MessagingService.deliverInvoiceEmail`                              | Sí con `INVOICE_EMAIL_DIRECT_SEND=true` (el worker reintenta, nunca se envía dos veces)                                                                                                     | Por defecto `false` → `pnpm board approve-draft`; 5 fallas / sin dirección → `invoice_due`                                                                                                                                                                                           |
| 16  | Recuperación ante caídas                                                                                                             | eventos de pago 30 s; `accounts.sync` + `resumeStalled` 5 min; avisos 5 min; worker de facturas | Sí (`resumeStalled` es **nuevo**)                                                                                                                                                           | Un pedido que quedó en `provisioning` (puede haber ocurrido una llamada al proveedor) queda para personas a propósito                                                                                                                                                                |

**Pagos duplicados vs adicionales (paso 2).** El mismo evento del proveedor entregado de nuevo (mismo id de evento, o
el mismo cobro sin una referencia de pago del proveedor distinta) es idempotente. Un pago adicional REAL —otro pago del
proveedor de un cobro ya pagado, el pago de otro cobro de un pedido que ya está pagado, o un pago de un pedido
cancelado— nunca se descarta ni se devuelve automáticamente: se registra como asiento `extra_payment_received`
(`refs.refundDue=true`, `refs.extraReason`; dinero recibido en la conciliación de liquidaciones, nunca ingreso del
pedido, sin factura), abre un caso `refund_request` escalado al directorio (motivo de tarea `case_refund_request`) y
envía un correo al cliente una sola vez —primero al correo de contacto, nunca al buzón del administrador de un dominio
que todavía no está activo—: «Hola: recibimos un pago adicional para tu pedido {ref}. No tienes que hacer nada: te lo
devolvemos dentro de 48 horas. Si tienes dudas, responde a este correo.» Una persona hace la devolución y el directorio
registra la reversión. Idempotente por (proveedor, cobro, referencia de pago).

Ninguna CLI forma parte del camino feliz: `pnpm board record-invoice` (facturación apagada),
`pnpm board accounts-sync` (el servidor ya hace el barrido), `pnpm rc:release` / `POST /admin/rc/release-pending`
(solo para `awaiting_balance`) y `pnpm board approve-draft` (solo borradores) son para los demás casos.

## 4. Puntos abiertos que requieren una decisión del dueño (no implementados)

- **A. Confirmación del pago para leads de correo / web — resuelto.** El chat/voz web no tiene envío saliente, así
  que un aviso de pedido (confirmación de pago, enlace del QR, resumen de cotización, detalles de compra) para un canal
  sin adaptador saliente se envía por correo al correo de contacto confirmado del pedido (`set_contact_details`; para
  un lead de correo, su propia dirección). Cuenta como `sent` solo si el proveedor de correo lo aceptó; si no, la fila
  del outbox queda `failed` (`no_contact_email`, `email_not_configured` o el código del proveedor). Cualquier otro
  mensaje en un canal sin adaptador falla con `channel_not_supported`: una línea de log nunca es una entrega. El correo
  de contacto confirmado antes del QR es el consentimiento transaccional de la confirmación del pago.
- **B. Las renovaciones no son automáticas.** Se aplica en el código (§1 "Las renovaciones siempre las completa
  una persona"): toda renovación pagada queda retenida para una persona y nunca llega a la llamada de alta de
  pedido. Automatizarlas requiere la llamada de renovación del proveedor (todavía no verificada) — se difiere a la
  etapa 2 del plan mensual ([products.es.md](products.es.md)).
- **C. `account_review: customer_billing_data_missing`** se abre para cada cliente nuevo aunque la identidad de
  facturación del pedido normalmente trae NIT y razón social. No bloquea la venta; completar de antemano el
  registro del cliente con la identidad de facturación (y descartar la tarea cuando esté completo) es decisión
  del dueño (identidad de la factura vs titular de la cuenta).
- **D. `INVOICE_EMAIL_DIRECT_SEND` es `false` por defecto.** Producción debe definirla en `true` para que el
  paso 15 sea automático (el dueño ya decidió el envío directo; es configuración, no código).
- **E. Configuración en Meta.** Crear y lograr la aprobación de las plantillas UTILITY `service_activated` (los
  4 parámetros del cuerpo indicados arriba) y `payment_confirmed`; definir
  `LICENSE_ACTIVE_WA_TEMPLATE=service_activated`. Solo la plantilla de licencia activa tiene control de aprobación
  en el código; las demás plantillas transaccionales se envían tal como están configuradas y fallan en Meta si no
  están aprobadas.
- Las brechas existentes siguen documentadas en
  [reseller-provider-balance.es.md §12](reseller-provider-balance.es.md) (respuesta de alta de pedido sin
  verificar, feriados, sin reintento automático de pedidos fallidos al proveedor reseller).
