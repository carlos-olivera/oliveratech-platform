# Pagos: integración con Kaia Pay

[English](payments-kaia-pay.md) · [Español](payments-kaia-pay.es.md)

> Kaia Pay es una **beta solo por invitación**. Pruébala en su sandbox.

> **Contrato: provisional (2026-12-01)**, transmitido por el agente del proveedor, **aún no verificado contra
> el servidor real: TODO-sync-with-kaia-pay.** Cada supuesto de abajo que depende del proveedor está aislado
> en `src/adapters/payments/kaia-pay/` y debe confirmarse en el sandbox antes de producción.

Código: `src/adapters/payments/kaia-pay/rest-provider.ts` (cliente REST),
`src/adapters/payments/kaia-pay/webhook-verifier.ts` (verificación de webhooks y normalización de eventos),
`src/application/charge-service.ts`, `src/application/payment-event-service.ts`.

## 1. Alcance: qué construimos y qué no

- **No** construimos una pasarela de pagos. Kaia Pay crea cobros QR y notifica los pagos; nosotros somos un
  cliente comercio.
- **No** implementamos el riel de liquidación. El riel de liquidación es interno de Kaia Pay: sin `encript64`, sin
  JWS del riel, y nunca llamamos ni exponemos el endpoint de webhook interno del riel.
- Kaia Pay **no** custodia fondos; los pagos al comercio van a su cuenta bancaria.

## 2. Alta del comercio (fuera de este código)

El alta **no es autoservicio**. La realiza el propietario del negocio en persona:

1. Invitación del proveedor.
2. Contrato beta.
3. Documentos de la persona jurídica y una **cuenta bancaria en BOB a nombre del comercio**.
4. Kaia Pay registra al comercio.
5. La API key se muestra **una sola vez**; guárdala directamente en el gestor de secretos.
6. Contrato de comisión (la comisión es por contrato de comercio, hasta un máximo indicado por el proveedor;
   nunca está escrita en el código aquí).

Hasta completar el alta no hay id de comercio (`mer_…`), ni API key, ni secreto de webhook; ejecuta con
`PAYMENT_PROVIDER=fake`.

## 3. Autenticación y URLs base

- `Authorization: Bearer <KAIA_PAY_API_KEY>`; las claves tienen la forma `pbk_live_…` o `pbk_test_…` (el
  arranque rechaza otros formatos). La clave viene **solo** de `KAIA_PAY_API_KEY` y nunca se registra en logs.
- URLs base (`KAIA_PAY_BASE_URL`, solo https):

| Entorno    | URL base                            |
| ---------- | ----------------------------------- |
| Sandbox    | `https://sandbox.pay.kaialatam.com` |
| Producción | `https://api.pay.kaialatam.com`     |

Las solicitudes expiran a los 10 s y no siguen redirecciones.

## 4. Identificadores

| Prefijo / formato | Significado                                         |
| ----------------- | --------------------------------------------------- |
| `mer_…`           | comercio                                            |
| `ch_…`            | cobro (`providerChargeId`)                          |
| `KPY-` + 16 hex   | referencia del cobro (= el `idTrans` del proveedor) |
| `evt_…`           | id del evento de webhook (clave de deduplicación)   |
| `whd_…`           | entrega de webhook                                  |
| `whsec_…`         | secreto de firma del webhook                        |

`externalReference` es **nuestro id de cotización**. **No es único** del lado del proveedor, así que nunca
buscamos cobros por ese valor; los emparejamos por `chargeId` y/o la referencia `KPY-`.

## 5. Envoltorio de respuesta

Éxito: `{ "ok": true, "data": … }`. Error: `{ "ok": false, "error": { "code", "message", "details" } }`.
Cualquier otra cosa se trata como `INVALID_RESPONSE`.

## 6. Crear un cobro: `POST /v1/charges`

| Aspecto                                                                                              | Comportamiento                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Idempotency-Key`                                                                                    | Obligatorio, 8–64 caracteres. Derivado solo del id de la cotización y del intento: intento 1 = `oat-q-` + los primeros 40 hex de sha256(`charge:<quoteId>`); intento n ≥ 2 = igual con sha256(`charge:<quoteId>:<n>`). Una fila de cobro por cotización; un intento nuevo (clave nueva) solo después de un rechazo definitivo. |
| Rechazo definitivo (4xx, p. ej. `VALIDATION_ERROR`, comercio inactivo, `409 IDEMPOTENCY_KEY_REUSED`) | No se cobró nada: cobro `failed`. Hasta 3 intentos por cotización: los intentos 1–2 dejan el pedido en `quoted` para que el cliente reintente (el intento 2 abre una tarea `payment_review` para visibilidad de operaciones); intento 3 ⇒ pedido `awaiting_human` + tarea `payment_review`.                                    |
| `409 IDEMPOTENCY_IN_PROGRESS`                                                                        | Reintenta con espera creciente y la **misma** clave (acotado); después, el cobro queda en `creating` y una llamada posterior reintenta con la misma clave.                                                                                                                                                                     |
| Error de red / tiempo de espera / 5xx / 429                                                          | Resultado desconocido; el cobro queda en `creating`; reintentar con la misma clave es seguro.                                                                                                                                                                                                                                  |
| `2xx` ilegible (`INVALID_RESPONSE`) o `qr_issued` sin ningún QR                                      | El proveedor creó/conoce el cobro: resultado desconocido, **no** es un rechazo. El cobro queda en `creating`, sin transición del pedido ni tarea; un warn registra solo las rutas del esquema que fallaron. Un reintento usa la misma clave y recupera el cobro.                                                               |
| `amount`                                                                                             | Decimal en BOB con exactamente 2 decimales, convertido de forma exacta desde unidades menores enteras (sin aritmética de punto flotante). Solo se admite BOB.                                                                                                                                                                  |
| `description`                                                                                        | ≤ 120 caracteres, sin datos personales (`Pedido <order id suffix>`).                                                                                                                                                                                                                                                           |
| `usoUnico`                                                                                           | `true` (QR de un solo uso).                                                                                                                                                                                                                                                                                                    |
| `externalReference`                                                                                  | nuestro id de cotización.                                                                                                                                                                                                                                                                                                      |
| `metadata`                                                                                           | solo `{ orderId, quoteId }`, sin datos personales.                                                                                                                                                                                                                                                                             |
| Opcionales                                                                                           | `tiempoDuracion` (minutos del QR, 1–999, desde `KAIA_PAY_QR_DURATION_MINUTES`); `nombreComercio` (≤ 20, desde `KAIA_PAY_MERCHANT_DISPLAY_NAME`). `fechaVencimiento` lo admite el proveedor, pero no se envía.                                                                                                                  |
| Vigencia del QR                                                                                      | El valor por defecto del proveedor es 15 minutos; **siempre usamos `expiresAt` de la respuesta**, nunca un valor calculado.                                                                                                                                                                                                    |

Campos usados de la respuesta `201`: `chargeId`, `reference`, `status`, `amount`, `amountCents`, `currency`,
`expiresAt`, `qr.payload`, `qr.imagePngBase64`, `qr_image_url`, `qr_page_url`. Cualquier campo del QR puede ser
`null` (el proveedor envía `qr.payload: null` cuando el QR es solo imagen); un enlace vacío o inválido se lee como
`null`. Los datos del QR se **transmiten exactamente** (nunca se construyen ni se reescriben).

**Verificación:** el `amount` devuelto (convertido a unidades menores), `amountCents` y `currency` deben ser
todos iguales a los de la cotización. Si no, el cobro pasa a `rejected_mismatch`, el QR nunca se ofrece, el
pedido pasa a `awaiting_human` y se abre una tarea `payment_review`.

## 7. Otros endpoints encapsulados

| Endpoint                                                             | Uso                                                                                              |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `GET /v1/payments/status?chargeId=…` o `?reference=…`                | Consulta informativa (`get_order_status` con `poll_provider=true`). **Nunca marca como pagado.** |
| `GET /v1/limits`                                                     | Se lee antes de cada cobro (consulta §9).                                                        |
| `GET /v1/settlements/latest`                                         | Vista de respaldo de liquidaciones, solo lectura (`get_settlement_info`).                        |
| `GET /v1/charges`, `GET /v1/charges/{id}`, `GET /v1/charges/{id}/qr` | Lecturas de operaciones/finanzas; no se exponen como herramientas de agentes.                    |
| `POST /v1/charges/{id}/cancel` (con clave de idempotencia)           | Uso de operaciones; no se expone como herramienta de agentes.                                    |
| `POST /v1/charges/{id}/refresh`                                      | Uso de operaciones; igual que la consulta de estado, **nunca marca como pagado**.                |

## 8. Estados del cobro

Las cadenas de estado del proveedor se tratan como opacas, excepto `paid` / `paid_late` en un evento
`charge.paid` verificado. Nuestro propio registro del cobro pasa por: `creating` → `qr_issued` → `paid` |
`expired` | `cancelled` | `failed` | `rejected_mismatch` (`cancel_requested` está reservado).

## 9. Límites

- El proveedor documenta límites beta por defecto; **no están escritos en el código** aquí.
- `GET /v1/limits` se lee al emitir, con una caché corta (`PROVIDER_LIMITS_CACHE_SECONDS`, 30 s por defecto).
- La forma de la respuesta no está documentada: un parser tolerante acepta varios nombres de campo plausibles
  (máximo por cobro; restante de la ventana móvil, o máximo − usado) y **falla de forma cerrada** si no puede
  determinar ambos valores. Falla ⇒ no hay cobro.
- Monto de la cotización por encima del máximo por cobro o del restante de la ventana ⇒ pedido
  `awaiting_human` + tarea `cap_review`.
- El comercio debe estar activo; los rechazos del proveedor son errores definitivos (no se cobra nada; primero se
  ofrece reintentar, escalamiento después del tercer intento; consulta §6). Límites ilegibles ⇒ no hay cobro; el
  cliente puede reintentar.
- Todo error de `issue_charge` que el cliente puede reintentar trae `error.details` (`retryable`, `attempts_left`,
  `charged: false`, `quote_valid_until`, `quote_valid_until_bo`, `customer_message`, `next_step`): los agentes
  dicen `customer_message` palabra por palabra y nunca escalan por su cuenta.

## 10. Webhooks

### Registro (solo propietario/operaciones)

**No hay herramienta de agente** para configurar webhooks (`webhook:configure` es una capacidad prohibida). El
propietario lo registra con la API key:

```bash
pnpm board kaia-pay-webhook-help     # prints the procedure; makes no network call

curl -X PUT "$KAIA_PAY_BASE_URL/v1/webhook" \
  -H "Authorization: Bearer $KAIA_PAY_API_KEY" -H "Content-Type: application/json" \
  -d '{"url":"https://<your-public-host>/webhooks/payments/kaia-pay","events":["charge.paid","charge.failed","charge.expired","charge.cancelled","settlement.confirmed","settlement.rejected","merchant.status_changed"]}'
```

Guarda el `whsec_…` devuelto como `KAIA_PAY_WEBHOOK_SECRET` (p. ej. `whsec_REPLACE_ME` en los ejemplos). La
ruta es `WEBHOOK_PATH` (por defecto `/webhooks/payments/kaia-pay`).

### Eventos

Según el contrato provisional, algunos tipos de evento se entregan por defecto y otros requieren suscripción
explícita (opt-in), y se puede disparar `webhook.test` para comprobar la entrega (TODO-sync-with-kaia-pay:
confirmar cuáles son por defecto). Tratamiento:

| Evento                                                   | Tratamiento                                                                              |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `charge.paid` (incl. `status: paid_late` / `late: true`) | El **único** evento que puede marcar como pagado (consulta §11)                          |
| `charge.expired` / `charge.cancelled`                    | Cobro y pedido (si sigue en `charge_issued`) → `expired` / `cancelled`                   |
| `charge.failed`                                          | Cobro `failed`; pedido (si sigue en `charge_issued`) `awaiting_human` + `payment_review` |
| `settlement.confirmed`                                   | Asiento de liquidación en el libro mayor + conciliación (consulta §12)                   |
| `settlement.rejected`                                    | Tarea `settlement_alert`                                                                 |
| `merchant.status_changed`                                | Tarea `merchant_status`                                                                  |
| `webhook.test`                                           | Se registra como evento de prueba                                                        |
| `charge.created`                                         | Se ignora (informativo)                                                                  |
| cualquier otro                                           | Se ignora (`unknown_event_type`)                                                         |

`charge.expired` / `charge.failed` / `charge.cancelled` para un cobro que ya está `paid` se ignoran.

`charge.cancelled` y `merchant.status_changed` son opt-in en el proveedor; la plantilla de registro que imprime
`pnpm board kaia-pay-webhook-help` se suscribe a ellos.

### Verificación

- Encabezados: `X-PayBo-Signature`, `X-PayBo-Event-Id`, `X-PayBo-Event-Type`; `apiVersion` `2026-11-10`.
- Firma: `t=<unix seconds>,v1=<hex>` donde `v1 = HMAC-SHA256(whsec, "{t}.{raw_body}")` sobre los bytes
  **crudos** del cuerpo.
- Tolerancia: 5 minutos (`KAIA_PAY_WEBHOOK_TOLERANCE_SECONDS`, 300 por defecto).
- Comparación en tiempo constante; se aceptan varios valores `v1=` (periodo de gracia de rotación del
  proveedor); también aceptamos nuestro propio secreto anterior `KAIA_PAY_WEBHOOK_SECRET_PREVIOUS` durante
  nuestra rotación.
- El id del evento debe coincidir con `evt_…`; si el cuerpo repite `id`/`type`, deben ser iguales a los
  encabezados.
- **Sin secreto ⇒ se rechaza todo webhook** (`401`). Esto también aplica con `PAYMENT_PROVIDER=fake`.
- Procesamiento: verificar → insertar en `payment_events` (único `(provider, event_id)` = deduplicación) →
  responder `200` de inmediato → un worker asíncrono procesa el evento. Los duplicados responden `200` con
  `duplicate: true`.

### Simular un pago en local

Con `PAYMENT_PROVIDER=fake`, define `KAIA_PAY_WEBHOOK_SECRET` con cualquier valor local de prueba
(≥ 16 caracteres), emite un cobro, lee su `provider_reference`, el monto y la moneda con `get_order_status`, y
envía un evento firmado. Los ids de cobro del proveedor falso son `ch_fake<n>`.

```bash
BODY='{"id":"evt_dev_1","type":"charge.paid","apiVersion":"2026-11-10","data":{"chargeId":"ch_fake1","reference":"KPY-<16 hex from get_order_status>","status":"paid","amount":"<decimal>","amountCents":<minor units>,"currency":"BOB","late":false}}'
T=$(date +%s)
SIG=$(printf '%s.%s' "$T" "$BODY" | openssl dgst -sha256 -hmac "$KAIA_PAY_WEBHOOK_SECRET" -hex | sed 's/^.* //')
curl -s -X POST "http://localhost:8080/webhooks/payments/kaia-pay" \
  -H "Content-Type: application/json" \
  -H "X-PayBo-Signature: t=$T,v1=$SIG" -H "X-PayBo-Event-Id: evt_dev_1" -H "X-PayBo-Event-Type: charge.paid" \
  --data-binary "$BODY"
```

## 11. Marcar un pedido como pagado

- Solo un evento `charge.paid` verificado puede marcar como pagado, y solo cuando el cobro del evento (por
  `chargeId` y/o referencia `KPY-`, que deben coincidir) es uno que emitimos nosotros, `amount`, `amountCents` y
  `currency` coinciden exactamente con el cobro y la cotización, el `status` del evento es `paid` o
  `paid_late`, y el proveedor no marcó `amountMismatch`. Si no: tarea `payment_review`, evento `rejected`.
- **Pago después de que venció la cotización** (pasó el `valid_until` de la cotización, o el pedido ya está
  `expired`; con o sin `late: true` / `paid_late`): se registra (libro mayor + trabajo de factura o tarea
  `invoice_due`), el pedido pasa a `paid` y de inmediato a `awaiting_human` + `payment_review`; nunca se
  aprovisiona automáticamente. Un evento `paid_late` dentro de la vigencia de la cotización se procesa como un
  pago normal (pedido `paid`; el asiento del libro mayor conserva `status: paid_late`).
- Un pago de un pedido en cualquier otro estado (ni `charge_issued` ni `expired`) se registra y se factura, y
  abre una tarea `payment_review` — salvo los pagos adicionales de abajo.
- **Pago duplicado vs adicional.** El mismo pago entregado de nuevo (mismo id de evento → deduplicado al ingresar; o
  el mismo cobro sin una referencia de pago del proveedor distinta, `providerPaymentId` / `payerProviderTxId`) es
  idempotente (`already_recorded`, no es dinero). Un pago adicional REAL — otro pago del proveedor de un cobro ya
  pagado (`second_payment_same_charge`), el pago de otro cobro de un pedido ya pagado (`order_already_paid`) o un
  pago de un pedido cancelado (`order_cancelled`) — nunca se descarta ni se devuelve automáticamente: un asiento de
  tipo `extra_payment_received` (`refs.refundDue=true`, `refs.extraReason`; cuenta como dinero recibido en la
  conciliación de liquidaciones, nunca como ingreso del pedido, sin factura; único por proveedor, cobro y referencia
  de pago, así que una reentrega es idempotente), un caso `refund_request` escalado al directorio (motivo de tarea
  `case_refund_request`) y un correo al cliente (primero al correo de contacto; nunca al buzón del administrador de
  un dominio que todavía no está activo): «Hola: recibimos un pago adicional para tu pedido {ref}. No tienes que
  hacer nada: te lo devolvemos dentro de 48 horas. Si tienes dudas, responde a este correo.» Una persona hace la
  devolución y el directorio registra la reversión (`pnpm board ledger-reverse`).
- Las consultas de estado y `refresh` nunca marcan como pagado. Las capturas de pantalla nunca se aceptan.

### Libro mayor al recibir el pago

Un único asiento `payment_received` solo con el monto **BRUTO**: sin comisión, sin neto. Campos de referencia:
`paymentProvider`, `chargeId`, `reference`, `externalReference`, `amount`, `amountCents`, `currency`, `status`
(`paid` | `paid_late`), `paidAt`, `eventId`, `late`, y solo cuando los envía el proveedor: `rail`,
`providerPaymentId`, `payerProviderTxId`. Los datos del pagador llegan enmascarados y no se guardan más allá
del `payerProviderTxId` opcional. El proveedor no emite PDF ni recibo. La factura: con la facturación SIAT
habilitada, la misma transacción escribe una fila en `invoice_jobs` y la factura se solicita automáticamente al
proveedor de facturación por correo ([siat-invoicing.es.md](siat-invoicing.es.md)); si no, una tarea
`invoice_due` en el directorio (board) recuerda a los humanos que la emitan. `issue_charge` se niega hasta que
se registre la identidad de facturación del comprador o la opción "sin factura"
(`datos_facturacion_faltantes`); un pedido "sin factura" no solicita factura.

## 12. Liquidación (dispersión)

- La comisión y el neto vienen **solo** de los eventos `settlement.confirmed` / `settlement.rejected` o de
  `GET /v1/settlements/latest`.
- El proveedor sincroniza las liquidaciones a las **08:00 y 12:00 America/La_Paz**; revisa `lastSyncedAt`.
- Un asiento `settlement_reported` en el libro mayor por cada `dispersionId`, con el bruto, la comisión, el
  neto y el conteo informados por el proveedor (monto del asiento = neto).
- La conciliación es **por lote**: `gross − commission = net`, y bruto/conteo frente a los pagos verificados
  aún no liquidados. Discrepancia ⇒ `settlement_alert`; nunca se corrige automáticamente.
- Las filas `transactions[]` de la liquidación no traen `chargeId` ni referencia `KPY-`; **no** suponemos
  ningún cruce por `txnCode` (TODO-sync-with-kaia-pay: verificar en el sandbox).
- La prueba vinculante del pago al comercio = liquidación del proveedor + extracto bancario. El pago puede
  tardar hasta 24 horas hábiles.

## 13. MCP OAuth opcional (no lo usa el backend)

- Solo producción: `https://mcp.pay.kaialatam.com/mcp` (servidor de autorización
  `https://auth.pay.kaialatam.com/`). El sandbox **no** tiene MCP.
- Scopes `kp:read`, `kp:charge`. No puede escribir webhooks y no reemplaza la API key.
- `KAIA_PAY_MCP_URL` existe solo para documentación/herramientas; el backend siempre usa REST.

## 14. Comportamiento al arrancar

| Configuración                         | Comportamiento                                                                                                              |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `PAYMENT_PROVIDER=fake` (por defecto) | Doble de prueba para desarrollo/pruebas; no se mueve dinero; se registra un aviso; **se rechaza con `NODE_ENV=production`** |
| `PAYMENT_PROVIDER=kaia-pay`           | Requiere `KAIA_PAY_API_KEY`, `KAIA_PAY_BASE_URL` y `KAIA_PAY_WEBHOOK_SECRET`; si no, el arranque falla                      |

Ejemplo (solo marcadores de posición):

```bash
PAYMENT_PROVIDER=kaia-pay
KAIA_PAY_BASE_URL=https://sandbox.pay.kaialatam.com
KAIA_PAY_API_KEY=pbk_test_REPLACE_ME
KAIA_PAY_WEBHOOK_SECRET=whsec_REPLACE_ME
```

## 15. Pendientes (TODO-sync-with-kaia-pay)

- [ ] Forma de la respuesta de `GET /v1/limits` (nombres de campo, unidades, definición de la ventana).
- [ ] Nombres de campo y unidades del payload de liquidación (`gross`/`commission`/`net` decimales frente a
      `…Cents`, `dispersionId`, `count`, `lastSyncedAt`).
- [ ] Envoltorio del cuerpo del webhook más allá de los encabezados (`id`, `type`, `apiVersion`, estructura de
      `data`).
- [ ] Qué eventos se entregan por defecto y cuáles son opt-in.
- [ ] Códigos de error para un comercio inactivo o suspendido.
- [ ] Campos adicionales del libro mayor que vale la pena registrar (riel, id de pago del proveedor).
- [ ] Si existe algún cruce a nivel de transacción entre las filas de liquidación y los cobros (`txnCode`).
- [ ] Cadenas de estado de cobro del proveedor.

## 16. Alerta de pago al dueño (opcional)

Cuando un cliente llega al paso de pago, la plataforma puede avisar a un endpoint propio del dueño. La alerta se
envía cada vez que se emite un QR de pago **nuevo**, es decir, cuando un pedido pasa a `charge_issued` con QR,
desde cualquier camino que llame a `issue_charge` (chat web, WhatsApp, el portal "Mi cuenta"). El único punto es
`ChargeService.createAtProvider`, después de confirmar el cobro (`qr_issued`) y la transición del pedido.

No se envía nada cuando se reutiliza un QR existente, cuando el proveedor de pasarela de pagos informa que el
cobro (repetido) ya está pagado (`awaiting_payment_confirmation`) ni cuando el cobro falla.

| Variable                         | Significado                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------- |
| `OT_PAYMENT_ALERT_WEBHOOK_URL`   | URL https del receptor                                                                |
| `OT_PAYMENT_ALERT_WEBHOOK_TOKEN` | 16–512 caracteres imprimibles, enviado como `Authorization: Bearer <token>` (secreto) |

Ambas definidas: activa. Ambas sin definir (o vacías): apagada, sin llamadas de red ni lecturas extra. Solo una
definida: apagada, con un aviso al arrancar (el arranque no falla).

La entrega es "dispara y olvida": un `POST` (`content-type: application/json`), timeout de 3 s, sin reintentos y
nunca esperado por el cobro, así que un receptor lento o caído nunca cambia ni demora el QR. Los resultados se
registran solo con los ids del pedido y del cobro y el estado HTTP o el nombre del error; nunca la URL, el token,
el cuerpo ni datos del cliente.

Cuerpo (los campos son `null` cuando no se conocen):

```json
{
  "event": "charge_issued",
  "occurred_at": "2026-01-01T12:00:00.000Z",
  "order_id": "…",
  "charge_id": "…",
  "quote_id": "…",
  "channel": "whatsapp | web_chat | web_voice | email | phone | other | portal",
  "customer": { "name": "…", "email": "…", "phone": "…" },
  "billing": {
    "invoice_requested": true,
    "legal_name": "…",
    "document_type": "NIT | CI | CEX | PAS | OD",
    "document_number": "…",
    "complement": null
  },
  "domain": "example.com",
  "product": { "product_type": "workspace", "sku": "…", "plan": "…", "operation": "new | renewal" },
  "users": 2,
  "term_months": 12,
  "amount": 100.5,
  "amount_minor": 10050,
  "amount_display": "Bs 100.50",
  "currency": "BOB",
  "qr_expires_at": "2026-01-01T12:15:00.000Z",
  "portal_url": "https://<origen del portal>/cuenta/cotizacion/<id de cotización>",
  "test": false
}
```

- `channel`: `portal` cuando el cliente generó el QR en "Mi cuenta"; si no, el canal del lead.
- `customer.email` / `phone`: el contacto del pedido confirmado antes del QR; si no hay, el identificador del lead
  en su canal.
- `portal_url`: solo con el portal de clientes activo (`ACCOUNT_PORTAL_ENABLED`).
- `test`: `true` con `PAYMENT_PROVIDER=fake`, una clave `pbk_test_` o una URL base `sandbox.`.

El cuerpo lleva datos personales del cliente a propósito: el receptor debe ser un endpoint que controle el dueño,
debe verificar el token bearer y no debe reenviarlo ni registrarlo más allá de lo que el dueño necesite.
