# Control de saldo del proveedor reseller

[English](reseller-provider-balance.md) · [Español](reseller-provider-balance.es.md)

El proveedor reseller es el mayorista del producto `workspace`. Las licencias se compran con un saldo prepagado en
el proveedor. Esta funcionalidad compra automáticamente solo cuando el saldo cubre el pedido y el pedido está dentro de los
topes; todo lo demás va a personas. Nunca mueve dinero: ni recargas ni reembolsos por ninguna API — un
reembolso es una tarea del directorio (board), decidida y ejecutada por personas fuera del sistema.

**Inerte por defecto.** Con `OT_RC_ENABLED=false` (valor por defecto) nada de esto se ejecuta: ninguna llamada al
proveedor, ninguna fila en las tablas `rc_*`, ningún campo nuevo en los resultados de las herramientas, y el endpoint de
liberación responde 404. El aprovisionamiento pasa por el `WorkspaceWholesaler` configurado, como antes.

## 0. Modelo de monedas (leer primero)

- **Moneda de la cuenta = la moneda en la que realmente está la billetera** (`OT_RC_ACCOUNT_CURRENCY`, por
  defecto `BOB`; verifíquela en el panel de operador del proveedor). Todo monto del lado del proveedor — saldo,
  reservas, libro mayor, costo, `required`, los topes convertidos, el umbral de saldo bajo, los montos del webhook
  y del correo, las respuestas de liberación y de conciliación — es un número entero de unidades menores
  (centavos) de esa moneda. `rc_order_gates` y `rc_ledger` registran la moneda por fila, tal como era en ese
  momento (nunca se reexpresa); una reserva tiene la moneda de su control.
- **La etiqueta del saldo puede estar mal.** La llamada de saldo de solo lectura responde `sellingcurrencysymbol`
  más `sellingcurrencybalance` / `sellingcurrencylockedbalance`. El símbolo es una etiqueta, no necesariamente la
  moneda real de la billetera: una billetera en USD (como muestra el panel de operador) puede venir etiquetada
  `"BOB"`. La etiqueta se acepta cuando es igual a `OT_RC_REPORTED_CURRENCY_LABEL` (por defecto:
  `OT_RC_ACCOUNT_CURRENCY`); los montos se leen entonces **en la moneda de la cuenta**, nunca se convierten.
  Cuando ambas difieren se registra una línea `info` al arrancar (ambos códigos, sin cifras). La respuesta de
  alta de pedido no trae moneda: su `sellingamount` se lee en la moneda de la cuenta.
- **Los tipos de cambio internos del proveedor.** El proveedor valora la billetera con sus propios tipos de
  cambio, que difieren del oficial del BCB. Por eso la tabla de costos se toma directamente del
  `reseller-price.json` del proveedor en la moneda de la cuenta (unidades menores por puesto-mes), nunca
  convertida por nosotros.
- **Los topes son política del negocio en USD** (`OT_RC_MAX_ORDER_USD` / `_DAY_USD`, o la fila de la base de
  datos de la §13). Con una cuenta que no es USD se convierten en cada verificación con el **tipo de cambio
  USD/<cuenta> guardado** (oficial del BCB, §13): `cap_minor = floor(cap_usd_minor × rate_micros / 10^6)`,
  aritmética entera exacta (el tipo de cambio como entero de punto fijo con 6 decimales). Ejemplo:
  `<order-cap-usd>` × `<rate>` → `<order-cap-bob>` por pedido. Con una cuenta en USD el tipo de cambio es 1 y
  los endpoints de tipo de cambio responden 404.
- **Falla cerrado:** un saldo con una etiqueta distinta de `OT_RC_REPORTED_CURRENCY_LABEL` nunca se compara — se
  trata como ilegible (`rc_currency_mismatch`, registrado en el log) → pending_balance / awaiting_balance. Un
  control creado en otra moneda queda retenido para personas (`rc_currency_mismatch`). Las sumas (reservas, tope
  diario, totales en espera, débitos) solo suman filas de la moneda actual de la cuenta.
- **Costo de respaldo con una cuenta en USD.** Para un SKU que no está en la tabla de costos el costo es el monto
  de la cotización en USD: el total de lista en USD; si no, el monto cobrado en BOB convertido con el tipo de
  cambio de la propia cotización; si no — una cotización en BOB sin tipo de cambio — con el tipo de cambio
  `USD/BOB` guardado (la fila de la §13 que quedó de cuando la cuenta era BOB); si no,
  `OT_RC_FX_USD_BOB_FALLBACK` si está definido: `ceil(bob_minor × 10^6 / rate_micros)`, redondeado HACIA ARRIBA
  (nunca subestimado). Sin tipo de cambio la cotización queda retenida (`rc_cost_unknown`). Mientras la cuenta
  sea USD los endpoints de tipo de cambio de la §13 responden 404, así que esa fila ya no cambia: mantenga en la
  tabla de costos todo SKU que venda y el respaldo no se usa.

### Configuración recomendada para una billetera en USD etiquetada BOB

Solo cifras de ejemplo ficticias (las reales se definen en la configuración del despliegue):

```dotenv
OT_RC_ACCOUNT_CURRENCY=USD              # lo que muestra el panel de operador
OT_RC_REPORTED_CURRENCY_LABEL=BOB       # lo que la API de saldo escribe en sellingcurrencysymbol
# centavos de USD por puesto-mes; un número o {"new":n,"renewal":n}, opcionalmente con "monthly":n (plazo de 1 mes)
OT_RC_COST_TABLE_JSON={"ws-starter":100,"ws-standard":{"new":200,"renewal":190}}
OT_RC_LOW_BALANCE=48.00                 # USD (aquí 2 × 12 meses de un puesto ws-standard)
OT_RC_MAX_ORDER_USD=100                 # los topes siguen en USD; tipo de cambio 1
OT_RC_MAX_DAY_USD=400
OT_RC_FX_USD_BOB_FALLBACK=10.00         # opcional: solo convierte cotizaciones en BOB de SKU ausentes de la tabla
```

Haga el cambio sin nada en curso: `pnpm rc:reconcile` no muestra reservas activas ni pedidos en
`awaiting_balance`. Las filas creadas en BOB siguen en BOB: quedan fuera de las sumas en USD, y un control en BOB
que llega a la activación queda retenido para personas (`rc_currency_mismatch`).

## 1. Flujo

```text
create_quote (workspace)
  │ cost = cost table (BOB) or the quote amount in BOB → required = cost × (1 + margin)
  │ caps (USD × stored FX → BOB): required > order cap, or today's total + required > day cap ──► awaiting_human (cap_review)
  │ available = live provider balance − active reservations      [balance-state row locked]
  ├─ required ≤ available ─► fulfillment_mode=reserved, reservation (expires with the quote, then the QR)
  └─ otherwise / balance unreadable ─► fulfillment_mode=pending_balance + activation_notice
                                       (agent reads it; accept_activation_notice before issue_charge)
issue_charge ── pending_balance without accepted notice ─► balance_notice_not_accepted (no QR)
verified charge.paid (PaymentEventService)
  │ tax invoice enqueued IN the payment transaction (enqueueInvoiceInTx) — both paths, once per charge
  ├─ renewal ─► awaiting_human (renewal_requires_manual) + account_review task; reservation released, gate
  │             stops counting; nothing is bought — a person renews at the provider panel (§2 "Renovaciones")
  ├─ reserved: reservation pinned; after data confirmation:
  │     live balance − other reservations ≥ required ? ─► provisioning: rc_order_attempt row, provider add order
  │                                                         ├─ ok ─► active, reservation consumed, rc_debit,
  │                                                         │        customer "licencia activa" (e-mail + WhatsApp)
  │                                                         └─ fail ─► failed (+ board task), reservation released
  │                                                  : no ─► awaiting_balance (alerts)
  └─ pending_balance ─► awaiting_balance at once (finance e-mail + rc.order.awaiting_balance webhook)
awaiting_balance
  ├─ finance release (POST /admin/rc/release-pending, pnpm rc:release): real balance, FIFO by paid_at,
  │     activate while it fits and the caps allow ─► customer "licencia activa" (same notice) ─► rc.release.completed
  ├─ SLA (paid_at + 2 business hours) passed ─► once: finance alert + rc.order.sla_breached,
  │     customer delay notice offering a refund, board task refund_option
  └─ board cancel (pnpm board cancel-order) — refund handled manually
```

Nuevo estado de pedido `awaiting_balance`: `paid | data_confirmed → awaiting_balance → provisioning |
awaiting_human | cancelled`. Cuenta como pagado (`PAID_OR_LATER`, `isOrderPaid`); etiqueta para el cliente
"pagado, en espera de activación". Los datos de aprovisionamiento se pueden seguir confirmando durante la espera.

## 2. Decisiones tomadas donde el encargo dejaba opción

- **Unidad de la tabla de costos**: `OT_RC_COST_TABLE_JSON` es SKU → unidades menores de la moneda de la cuenta
  (centavos de BOB o de USD) **por puesto por mes**, ya sea un número (ambas operaciones) o `{ "new": n, "renewal": n }` (la
  `operation` del pedido elige uno); costo = entrada × puestos × meses. La forma de objeto puede agregar
  `"monthly": n` — el costo por puesto de un **plazo de 1 mes** (plan mensual de workspace): un pedido de 1 mes
  cuesta `monthly × puestos`; sin `monthly` recurre al monto de la cotización (`fallback_quote`, conservador) —
  nunca a la cifra mensual del plan anual, que subestima un plazo de 1 mes. Las claves pueden incluir SKU que el
  plugin todavía no vende (`ws-plus`, `ws-enterprise`): no hacen daño. Un SKU sin entrada recurre al monto de la
  cotización en la moneda de la cuenta (el monto cobrado cuando se cobra en ella; un monto en USD × el tipo de
  cambio guardado, redondeado hacia arriba; con una cuenta en USD, un monto en BOB ÷ el tipo de cambio USD/BOB
  guardado, redondeado hacia arriba — §0), registrado como `cost_source=fallback_quote`. Si no existe ninguno,
  la cotización queda retenida (`rc_cost_unknown`). Los costos reales viven solo en la configuración del
  despliegue (archivo del propietario), nunca en el repositorio.
- **Margen**: `required = ceil(cost × (1 + OT_RC_BALANCE_MARGIN_PCT/100))` al centavo. Los topes comparan
  `required`, no el costo.
- **Plazo**: `workspace` se vende **a 12 meses** (`termsMonths: [12]`; cualquier otro plazo →
  `term_not_supported` en `create_quote`). Con `WORKSPACE_MONTHLY_ENABLED=true` se agrega el plazo de 1 mes
  (`[12, 1]`, etapa 1 del plan mensual, [products.es.md](products.es.md)): se cotiza solo con entradas de precio
  explícitas `termMonths: 1` (nunca el precio mensual del plan anual) y se costea con la cifra `monthly` de la
  tabla de costos (si no, `fallback_quote`).
- **Renovaciones**: el código nunca las compra (anuales y mensuales por igual). La llamada de alta de pedido nunca
  debe renovar y la llamada de renovación del proveedor no está integrada: una renovación pagada pasa a
  `awaiting_human` (`renewal_requires_manual`, una tarea `account_review`) en la transacción del pago, su reserva
  se libera (fila `reservation_release` del libro, detalle `held:renewal_requires_manual`) y su control deja de
  contar para el tope diario. `advance` y la ejecución de liberación retienen igual las renovaciones pagadas
  antes (resultado `held` de la liberación), y el adaptador rechaza `operation=renewal` sin llamar al proveedor.
  Una persona renueva en el panel del proveedor y luego ejecuta `pnpm board subscription-apply-order <orderId>`
  ([automatic-sale.es.md §1](automatic-sale.es.md)).
- **Saldo ilegible al cotizar → pending_balance** (registrado como `rc_balance_unavailable`): al cliente se le
  informa el plazo diferido en lugar de rechazarlo; no se compra nada hasta que una lectura real posterior lo
  cubra. Al activar, un saldo ilegible también significa `awaiting_balance`. La ejecución de liberación con un
  saldo ilegible no activa nada (HTTP 503).
- **Tope diario** (tope diario en USD × tipo de cambio, día de America/La_Paz): suma de `required` de las filas
  de control creadas ese día que todavía cuentan — reservas (activas o consumidas), ventas con saldo pendiente y
  pedidos en espera. Un control deja de contar cuando su reserva impaga vence, su activación falla, o su pedido
  pendiente impago vence o se cancela. La ejecución de liberación además mantiene los débitos del proveedor registrados
  hoy más la propia ejecución bajo el mismo tope (freno de gasto).
- **Retenciones por encima del tope** (`rc_order_usd_cap_exceeded`, `rc_day_usd_cap_exceeded`,
  `rc_cost_unknown`) no se pueden liberar con `pnpm board release-order`: las manejan personas (comprar en el proveedor a
  mano, o cancelar).
- **Vida de la reserva**: la validez de la cotización, luego el vencimiento del QR una vez emitido el cobro; fija
  (sin vencimiento) una vez pagada; consumida cuando el proveedor responde con éxito, liberada ante un fallo o cuando el
  pedido pasa a `awaiting_balance`. Las reservas vencidas se barren en cada cotización/reclamo/liberación y cada
  5 minutos.
- **Los pedidos pendientes pasan a `awaiting_balance` al pagar**, incluso antes de confirmar los datos (Finanzas
  necesita la alerta y el SLA empieza al pagar). La liberación salta los pedidos cuyos datos no están
  confirmados (`blocked: data_not_confirmed`) sin detener la cola; se detiene (FIFO estricto) en el primer
  pedido que no cabe en el saldo o en el presupuesto del día.
- **El CLI de liberación requiere la credencial del directorio**; `rc:sla-check` y `rc:reconcile` no necesitan
  la credencial del directorio, solo el entorno del despliegue (Postgres, `OT_RC_ENABLED=true`).
- **Correo del cliente registrado**: el correo de contacto de la compra (`set_contact_details`, antes del QR); si
  no, los contactos de correo de la cuenta del cliente (primero los verificados); si no, el correo del lead; una
  dirección del dominio nuevo del pedido (p. ej. el correo del administrador confirmado) solo como último recurso.
- **Renovaciones en "Mi cuenta"**: la página de cotización muestra el aviso exacto sobre la casilla de aceptación
  ("… y el plazo de activación"); enviarla registra la aceptación del aviso (evento de auditoría
  `activation_notice_accepted`).
- **Tarea de reembolso por SLA**: nuevo tipo de tarea del directorio `refund_option` (motivo
  `rc_activation_sla_breached`).

## 3. Aviso al cliente (es-BO, exacto)

Dentro del horario hábil, cuando se emitirá una factura (la identidad de facturación del pedido tiene NIT/CI y
razón social):

> Tu licencia se activa dentro de las 2 horas hábiles siguientes al pago (lunes a viernes y sábados hasta las
> 16:00). Tu factura está siendo emitida, te llega por correo apenas la emita nuestro proveedor. ¿Querés
> continuar?

Los pedidos "sin factura" (NIT y razón social en blanco: no se emite factura) omiten la frase de la factura:

> Tu licencia se activa dentro de las 2 horas hábiles siguientes al pago (lunes a viernes y sábados hasta las
> 16:00). ¿Deseas continuar?

Fuera del horario hábil, "dentro de las 2 horas hábiles siguientes al pago" pasa a ser "el próximo día hábil antes
de las 10:00" (en ambas variantes). La frase de la factura sigue la misma regla que la facturación al pagar
(`isSinFactura` en `src/domain/invoicing.ts`, aplicada por `src/application/invoice-enqueue.ts`): solo la
elección explícita "sin factura" la omite; un pedido sin identidad de facturación registrada sigue debiendo su
factura, así que la frase se mantiene (`INVOICE_REQUIRE_BILLING_IDENTITY=false`).

Orden de los pasos: identidad de facturación, luego el aviso, luego el QR. `create_quote` devuelve
`fulfillment_mode` y `activation_notice`; mientras la identidad de facturación sea obligatoria
(`INVOICE_REQUIRE_BILLING_IDENTITY=true`) y todavía no esté registrada, `activation_notice` es `null` y
`accept_activation_notice` rechaza con `datos_facturacion_faltantes`. `set_billing_details` devuelve el
`activation_notice` redactado según la elección registrada (también en `get_order_status`); el agente lo lee
palabra por palabra, pregunta, y solo después de un sí explícito llama a
`accept_activation_notice { order_id, quote_id, accepted: true }` (se guarda la marca de tiempo). `issue_charge`
rechaza con `balance_notice_not_accepted` hasta entonces. Si la elección de factura cambia la redacción de un
aviso ya aceptado (antes del QR), la aceptación se borra y el cliente acepta el texto nuevo. En "Mi cuenta" el
aviso se muestra junto al formulario de facturación (redactado según la identidad registrada o precargada); si el
formulario enviado cambia su redacción, no se acepta nada y la página muestra el texto correcto para aceptar de
nuevo.

Calendario hábil (`src/domain/business-calendar.ts`, separado del `BUSINESS_HOURS` de voz): lunes a viernes
`OT_BUSINESS_HOURS_WEEKDAY` (por defecto 08:00–18:00), sábado `OT_BUSINESS_HOURS_SATURDAY` (por defecto
08:00–16:00, o `closed`), domingo cerrado, America/La_Paz. `addBusinessHours(Sat 15:30, 2) = Mon 09:30`.

## 4. Endpoints, herramientas y CLI

| Superficie                                               | Quién                                    | Qué                                                                                                 |
| -------------------------------------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `POST /admin/rc/release-pending`                         | agente de Finanzas (Bearer)              | ejecución de liberación; cuerpo opcional `{ "dry_run": boolean, "max_orders": 1–200 }`              |
| `pnpm rc:release [--dry-run] [--max-orders N]`           | directorio (BOARD_TOKEN)                 | el mismo servicio                                                                                   |
| `pnpm rc:sla-check`                                      | programador de tareas / operaciones      | barrido + verificación de SLA (también cada 5 min en el servidor)                                   |
| `pnpm rc:reconcile`, MCP `get_wholesaler_reconciliation` | operaciones; `finance_supervisor`, `ceo` | saldo en vivo vs reservas, totales en espera, totales del libro mayor del proveedor reseller, topes |
| MCP `accept_activation_notice`                           | `sales`, `web_attention`                 | registra la aceptación del cliente del aviso de saldo pendiente                                     |
| `GET/POST /admin/rc/limits`, `pnpm rc:limits`            | agente CEO (Bearer propio) / directorio  | topes en USD (§13)                                                                                  |
| `GET/POST /admin/rc/fx-rate`, `pnpm rc:fx`               | agente CEO (Bearer propio) / directorio  | tipo de cambio USD/BOB (§13)                                                                        |

El endpoint existe solo con `OT_RC_ENABLED=true` **y** `OT_FINANCE_RELEASE_TOKEN` definido (si no, 404). Token:
≥ 32 caracteres, comparado en tiempo constante (sha256 de ambos lados); 401 ante un token ausente o incorrecto;
límite de tasa por IP antes de la autenticación (`OT_FINANCE_RELEASE_RATE_PER_MINUTE`, por defecto 6); cuerpo
≤ 1 KiB, esquema estricto.

Respuesta (las refs son ids de pedido; sin datos del cliente; montos en `currency`):

```json
{
  "status": "ok",
  "dry_run": false,
  "currency": "BOB",
  "activated": [{ "ref": "ord_…", "required": "<amount>", "rc_order_id": "<rc-order-id>" }],
  "failed": [],
  "held": [],
  "remaining": [{ "ref": "ord_…", "required": "<amount>" }],
  "balance": "<amount>",
  "available": "<amount>",
  "shortfall": "<amount>",
  "sla": { "notified": [] }
}
```

`pnpm rc:reconcile` / `get_wholesaler_reconciliation` responden `currency`, `rc_balance`, `balance_source`
(`live | unavailable`), `reserved`, `available`, `low_threshold`, `awaiting_balance { count, required }`,
`shortfall`, `reservations[] { status, count, amount }`, `ledger[] { kind, currency, count, amount }` y
`caps { max_order_usd, max_day_usd, fx_rate, fx_stale, order_cap, day_cap }`.

`status: "rc_unavailable"` (HTTP 503) cuando no se puede leer el saldo. `remaining[].blocked` es
`data_not_confirmed` o `day_cap` cuando algo distinto del saldo detiene un pedido; `held` lista los pedidos
pasados a personas (por encima del tope por pedido, con un intento ya registrado en el proveedor, o un control en otra
moneda).

## 5. Webhook de Finanzas

`POST OT_GROKBOT_FINANCE_WEBHOOK_URL`, JSON, timeout de 5 s, como máximo un reintento (error de red, 5xx, 429),
nunca en la ruta del dinero (se envía desacoplado después del commit). Se omite (log de nivel info) cuando la URL
o el secreto no están definidos. El resultado se registra solo por id de entrega.

Encabezados: `X-OT-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<rawBody>")>`, `X-OT-Event:
<event>`, `X-OT-Delivery: <uuid>` (= `delivery_id`).

```json
{
  "event": "rc.order.awaiting_balance | rc.order.sla_breached | rc.order.autorenew_on | rc.balance.low | rc.release.completed | rc.proxy.missing | rc.limits.changed | rc.limits.reverted | rc.fx_rate.changed | rc.fx_rate.stale",
  "delivery_id": "uuid",
  "occurred_at": "2026-03-10T12:00:00.000Z",
  "currency": "BOB",
  "order": {
    "ref": "ord_…",
    "sku": "ws-starter",
    "quantity": 2,
    "term_months": 12,
    "required": "<amount>",
    "cost_source": "cost_table | fallback_quote",
    "paid_at": "ISO UTC | null",
    "sla_due_at": "ISO UTC | null"
  },
  "balance": {
    "rc_balance": "decimal | null (unreadable / not read)",
    "reserved": "decimal",
    "available": "decimal | null",
    "shortfall": "decimal | null",
    "low_threshold": "decimal"
  },
  "billing_name": "EMPRESA FICTICIA S.R.L. | null"
}
```

`order` es `null` en todos los eventos excepto `rc.order.*`. Los montos son cadenas decimales en `currency` (la
moneda de la cuenta del proveedor reseller). `rc.limits.changed` / `rc.limits.reverted` agregan un objeto `limits` y
`rc.fx_rate.*` un objeto `fx` (§13); esos eventos no leen el saldo del proveedor reseller (`rc_balance`, `available`, `shortfall`
son null).

```json
"limits": {
  "kind": "limits | limits_revert_expired",
  "old": { "max_order_usd": "<order-cap-usd>", "max_day_usd": "<day-cap-usd>", "effective_until": null },
  "new": { "max_order_usd": "<new-order-cap-usd>", "max_day_usd": "<day-cap-usd>", "effective_until": null },
  "order_cap": "<order-cap-bob>", "day_cap": "<day-cap-bob>", "fx_rate": "<rate>",
  "requested_by": "<owner> via CEO agent", "reason": "…", "request_id": "lim-…", "actor": "admin_endpoint | cli | system"
}
"fx": {
  "pair": "USD/BOB", "old_rate": "<old-rate>", "rate": "<rate>", "change_pct": "<pct>",
  "source_url": "https://www.bcb.gob.bo/…", "rate_date": "2026-12-11", "updated_at": "ISO", "age_hours": 0,
  "forced": false, "requested_by": "…", "reason": "…", "request_id": "fx-2026-12-11", "actor": "admin_endpoint"
}
```

`billing_name` (razón social) es el único dato del cliente; nunca NIT, correo, teléfono ni dominio.

Verificación (receptor, Node):

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verify(secret, header, rawBody, nowSeconds = Math.floor(Date.now() / 1000)) {
  const m = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header ?? '');
  if (!m || Math.abs(nowSeconds - Number(m[1])) > 300) return false; // rechaza entregas viejas o repetidas
  const expected = createHmac('sha256', secret).update(`${m[1]}.${rawBody}`, 'utf8').digest();
  const got = Buffer.from(m[2], 'hex');
  return got.length === expected.length && timingSafeEqual(got, expected);
}
// Usa el cuerpo crudo de la petición (los bytes tal como llegaron), no JSON re-serializado. Deduplica por X-OT-Delivery.
```

## 6. Alertas

- **awaiting_balance** (cada entrada): correo a `OT_FINANCE_ALERT_EMAIL` a través del remitente de avisos de
  Resend existente (`NOTICES_EMAIL_FROM`): ref del pedido, SKU, cantidad, plazo, required (incl. margen, origen
  del costo), saldo del proveedor reseller, reservado, disponible, faltante — en BOB con el equivalente en USD al tipo de cambio
  guardado para facilitar la lectura (`BOB <amount> (≈ USD <amount>)`) — razón social, fecha de pago, SLA. Más el
  webhook. Dirección no definida → log de advertencia, se omite.
- **Saldo bajo**: cuando el saldo disponible (saldo − reservas) leído después de una cotización, activación o
  liberación está por debajo de `OT_RC_LOW_BALANCE` (moneda de la cuenta; obligatorio en producción, un valor de
  ejemplo fuera de ella). Un umbral derivado de la tabla de costos (un múltiplo del costo a 12 meses de un puesto
  `ws-standard`, precio de alta nueva; si no, el equivalente de un respaldo ficticio en USD,
  `src/domain/rc-balance.ts`) solo existe para configuraciones creadas sin él (pruebas). Como máximo una vez cada
  12 h, persistido (`rc_alert_state`, reclamo atómico).
- **SLA vencido**: una vez por pedido (`sla_breached_at` se fija de forma atómica): correo a Finanzas + webhook,
  correo de demora al cliente ofreciendo un reembolso, tarea del directorio `refund_option`.
- **Liberación completada**: solo webhook.
- **Topes / tipo de cambio modificados, topes temporales revertidos, tipo de cambio desactualizado** (§13):
  correo a Finanzas + webhook; el de desactualizado como máximo una vez cada 12 h.
- **Renovación automática informada como ACTIVA** (§14): tarea del directorio `escalation` por pedido; correo a
  Finanzas + `rc.order.autorenew_on` como máximo una vez cada 12 h.
- **Proxy ausente** (producción, §9a): correo a Finanzas + webhook `rc.proxy.missing` + tarea del directorio
  `escalation`, como máximo una vez cada 12 h.
- Cliente: correo "Tu licencia ya está activa" **y** la plantilla de WhatsApp `LICENSE_ACTIVE_WA_TEMPLATE` (cuando
  Meta la aprobó) en cada activación — inmediata después del pago o por la liberación de finanzas — exactamente una
  vez por pedido (fila durable `order_notices` escrita con la activación, reintentada por el barrido de 5 minutos).
  Ver [automatic-sale.es.md](automatic-sale.es.md).

## 7. Facturación (SIAT, conectada)

La facturación fiscal no forma parte del control: se dispara al **confirmarse el pago**, nunca al activar, desde
la integración de facturación SIAT ([siat-invoicing.es.md](siat-invoicing.es.md)). `PaymentEventService` llama a
`enqueueInvoiceInTx` (src/application/invoice-enqueue.ts) dentro de la misma transacción que registra el pago
verificado, para todo resultado pagado — reservado (→ activación automática), saldo pendiente (→
`awaiting_balance`), retenido para revisión, pagado en un estado inesperado — antes de que el control fije la
reserva. Así ambas rutas del control comparten un solo mecanismo y el destino posterior del pedido (activación,
`awaiting_balance`, liberación por Finanzas, un pedido fallido en el proveedor reseller) nunca crea ni omite una factura. Después del
commit se activa el worker de facturación (`services.invoicing`).

- Exactamente una vez por cobro: una fila `invoice_jobs` (seq 0, única por cobro); un `charge.paid` repetido o
  reenviado ya está registrado en el libro mayor y no encola nada (probado, reservado y saldo pendiente).
- Facturación apagada (`INVOICING_ENABLED=false` o sin proveedor/emisor): una tarea humana `invoice_due`
  (`payment_received_issue_tax_invoice`), como antes.
- "Sin factura" (el cliente dejó en blanco NIT/CI y razón social): ni job, ni tarea, ni correo al proveedor; la
  reserva, la activación, `awaiting_balance`, las alertas y la liberación siguen sin cambios. El correo de alerta
  a Finanzas y el webhook llevan entonces `billing_name` null ("(pendiente)" en el correo): la razón social sale
  de la identidad de facturación del pedido, si no del registro del cliente.
- El puerto provisional anterior (`InvoiceEnqueuer`, adaptador que no hacía nada, llamada después del commit) se
  eliminó cuando se fusionó la rama de facturación: un segundo disparador posterior al commit habría sido
  redundante.

## 8. Datos (migración `008_rc_balance.sql`, aditiva)

- Se amplía el check de `orders.state` con `awaiting_balance`.
- `rc_balance_state` — una fila, bloqueada `FOR UPDATE` por cada reserva/reclamo/liberación (serialización entre
  réplicas; el adaptador en memoria serializa dentro del proceso).
- `rc_order_gates` — por pedido: modo, `currency`, `cost_minor`, `required_minor`, origen del costo, plazo
  estimado, aceptación del aviso, tiempos de pago/SLA/activación, `released_at` (contabilidad del tope diario).
- `rc_reservations` — una por pedido: `amount_minor` (la moneda del control),
  `active | consumed | released | expired`, `expires_at` (null = fija).
- `rc_alert_state` — última alerta limitada por tipo (`balance_low`, `proxy_missing`, `fx_stale`,
  `autorenew_on`).
- `rc_ledger` — solo de anexado (UPDATE/DELETE/TRUNCATE rechazados por trigger), `currency` + `amount_minor`,
  `balance_before_minor`, `balance_after_minor`: `reservation`, `reservation_release`, `rc_order_attempt` (único
  por pedido, escrito antes de llamar al proveedor reseller), `rc_debit` (único por pedido; el monto informado por el proveedor, si no el
  costo estimado — ver `detail`), `rc_debit_failed`, `balance_snapshot`, `manual_adjustment` (reservado para
  futuras correcciones del directorio).

Numeración: la 008 se escribió mientras la `007` estaba reservada por otra rama (fusionada después como
`007_siat_invoicing.sql`). El ejecutor (`migrate()`) aplica todo archivo que aún no esté registrado, en orden de
nombre, así que una `007_*` fusionada después de la 008 igualmente se aplica; la prueba unitaria solo exige
números que empiecen en 001, sean únicos y crecientes. La 008 no depende de la 007. `009_rc_limits.sql` (topes,
tipo de cambio, auditoría — §13) sigue a la 008.

## 9. Configuración

| Variable                                                  | Valor por defecto            | Notas                                                                                                                                                      |
| --------------------------------------------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OT_RC_ENABLED`                                           | `false`                      | interruptor general                                                                                                                                        |
| `OT_RC_API_BASE_URL`                                      | `https://httpapi.com`        | https                                                                                                                                                      |
| `OT_RC_PROXY_URL`                                         | —                            | secreto; proxy de reenvío con la IP fija, obligatorio en producción §9a                                                                                    |
| `OT_RC_AUTH_USERID`, `OT_RC_API_KEY`                      | —                            | gestor de secretos; obligatorios en producción cuando está habilitado                                                                                      |
| `OT_RC_RESELLER_ID`                                       | `OT_RC_AUTH_USERID`          | `reseller-id` de la lectura de saldo (el proveedor lo exige)                                                                                               |
| `OT_RC_ACCOUNT_CURRENCY`                                  | `BOB`                        | Moneda de la billetera del proveedor reseller; todo monto del proveedor la usa (§0)                                                                        |
| `OT_RC_REPORTED_CURRENCY_LABEL`                           | `OT_RC_ACCOUNT_CURRENCY`     | 3 letras; etiqueta del saldo leída como la moneda de la cuenta; cualquier otra etiqueta falla cerrado (§0)                                                 |
| `OT_RC_REGION`                                            | `gbl`                        | segmento de ruta de `/api/gapps/{region}/add.json`                                                                                                         |
| `OT_RC_CUSTOMER_ID`                                       | —                            | Cliente del proveedor reseller bajo el que se hacen los pedidos; obligatorio en producción                                                                 |
| `OT_RC_PLAN_MAP_JSON`                                     | —                            | SKU → id de plan del proveedor reseller, p. ej. `{"ws-starter":"<rc-plan-id>"}` (ids del catálogo del proveedor para su región); obligatorio en producción |
| `OT_RC_COST_TABLE_JSON`                                   | `{}`                         | unidades menores de la moneda de la cuenta por puesto-mes, `n` o `{new,renewal[,monthly]}`; nunca se sube al repositorio                                   |
| `OT_RC_BALANCE_MARGIN_PCT`                                | obligatorio en prod. (abajo) | margen de seguridad sobre el costo (§2)                                                                                                                    |
| `OT_RC_MAX_ORDER_USD`, `OT_RC_MAX_DAY_USD`                | obligatorio en prod. (abajo) | USD; valores por defecto mientras no haya fila en la base de datos (§13); pedido ≤ día ≤ techos; definir por despliegue                                    |
| `OT_RC_LIMITS_CEILING_ORDER_USD`, `…_DAY_USD`             | obligatorio en prod. (abajo) | techos duros en USD de los cambios en tiempo de ejecución; definir por despliegue                                                                          |
| `OT_RC_FX_USD_BOB_FALLBACK`                               | obligatorio en prod. (abajo) | tipo de cambio USD→moneda de la cuenta hasta que exista uno guardado; cuenta en USD: opcional, solo costo de respaldo en BOB (§0)                          |
| `OT_RC_FX_MIN`, `OT_RC_FX_MAX`                            | en el código                 | límites absolutos (también con `force`)                                                                                                                    |
| `OT_RC_LIMITS_ADMIN_TOKEN`                                | —                            | ≥ 32 caracteres, ≠ token de liberación; no definido → endpoints de la §13 responden 404                                                                    |
| `OT_RC_LIMITS_RATE_PER_MINUTE`                            | `10`                         | por IP del cliente, antes de la autenticación                                                                                                              |
| `OT_RC_LOW_BALANCE`                                       | obligatorio en prod. (abajo) | moneda de la cuenta; ver §6                                                                                                                                |
| `OT_BUSINESS_HOURS_WEEKDAY`, `OT_BUSINESS_HOURS_SATURDAY` | `08:00-18:00`, `08:00-16:00` | se admite `closed` para el sábado                                                                                                                          |
| `OT_FINANCE_ALERT_EMAIL`                                  | —                            | p. ej. `finanzas@example.com`; no definido → se omiten los correos                                                                                         |
| `OT_GROKBOT_FINANCE_WEBHOOK_URL`, `…_SECRET`              | —                            | se definen juntos; secreto ≥ 32 caracteres                                                                                                                 |
| `OT_FINANCE_RELEASE_TOKEN`                                | —                            | ≥ 32 caracteres; no definido → el endpoint responde 404                                                                                                    |
| `OT_FINANCE_RELEASE_RATE_PER_MINUTE`                      | `6`                          | por IP del cliente                                                                                                                                         |

Con `OT_RC_ENABLED=true` y sin credenciales fuera de producción, se usa el cliente falso en memoria (saldo 0) con
una advertencia, así que todo pedido queda en pending_balance y no se compra nada.

**Las cifras de política del negocio no tienen valor por defecto en producción.** Con `NODE_ENV=production` y
`OT_RC_ENABLED=true`, el arranque falla nombrando cada variable sin definir: `OT_RC_BALANCE_MARGIN_PCT`,
`OT_RC_MAX_ORDER_USD`, `OT_RC_MAX_DAY_USD`, `OT_RC_LIMITS_CEILING_ORDER_USD`, `OT_RC_LIMITS_CEILING_DAY_USD`,
`OT_RC_LOW_BALANCE` y `OT_RC_FX_USD_BOB_FALLBACK` (salvo que la moneda de la cuenta sea USD; entonces queda sin
definir salvo que se configure — nunca la cifra de ejemplo). Fuera de producción
toman los valores ficticios de `.env.example` (`NON_PRODUCTION_DEFAULTS` en `src/config/env.ts`); las cifras
reales viven solo en la configuración del despliegue.

## 9a. IP de salida fija: proxy de reenvío (`OT_RC_PROXY_URL`)

El proveedor reseller acepta llamadas a la API solo desde IP en lista de permitidas, así que el tráfico hacia el proveedor sale por un proxy
de reenvío HTTP(S) con una IP fija: `OT_RC_PROXY_URL=http://user:pass@host:3128` (secreto).

- **Solo el adaptador del proveedor reseller lo usa.** `HttpResellerProviderClient` construye su propio `ProxyAgent` de undici y lo
  pasa como `dispatcher` de sus propias peticiones (el `fetch` de undici, fijado en `undici ~7.30.5`). Nada
  define `setGlobalDispatcher`, `HTTP_PROXY` ni `HTTPS_PROXY`: Kaia Pay, Resend, PostHog, ElevenLabs, Google, el
  proveedor de embeddings y el webhook de Finanzas siguen saliendo directo (probado, incluido un escaneo del código
  fuente que verifica que solo `src/adapters/reseller-provider/http-client.ts` referencia undici/dispatchers).
- Los destinos HTTPS van por túnel (CONNECT), así que el proxy ve solo `host:443`, no la URL que lleva las
  credenciales del proveedor. Las credenciales del proxy se sacan de la URI y se envían como un token Basic en
  `Proxy-Authorization`.
- **Manejo del secreto**: se valida como URL `http(s)://[user:password@]host:port` al arrancar (los errores
  nombran la variable, nunca el valor); se redacta por clave (`proxy`) y por el patrón de credenciales en URL;
  nunca se registra en el log — ante un fallo del proxy o de red solo se registra el nombre del error y el error
  es `Reseller provider unavailable: network`.
- **Ausente en producción** (`NODE_ENV=production`, `OT_RC_ENABLED=true`, adaptador HTTP): la app igual arranca
  (el resto de la plataforma sigue funcionando; el arranque registra `rc_proxy_not_configured`), pero el
  adaptador nunca hace una llamada directa. Las lecturas de saldo fallan con `rc_proxy_not_configured` → las
  cotizaciones pasan a `pending_balance`, los pedidos pagados esperan en `awaiting_balance`, la ejecución de
  liberación responde 503; una llamada de pedido devolvería `{ ok: false, reason: 'rc_proxy_not_configured' }`
  (no se envía nada). Cada rechazo dispara la alerta `rc.proxy.missing`: correo a Finanzas + webhook
  (`order: null`) + una tarea del directorio `escalation`, como máximo una vez cada 12 h (reclamo persistido
  `proxy_missing`, como la alerta de saldo bajo). Se descartó negarse a arrancar: tiraría ventas, pagos y soporte
  por un error de configuración que solo afecta al mayorista.
- **Fuera de producción** (o con el cliente falso) las llamadas pueden salir directo; con `OT_RC_PROXY_URL`
  definido también usan el proxy allí.

## 10. API del proveedor reseller (a verificar antes de habilitar)

- `GET {base}/api/billing/reseller-balance.json?auth-userid=…&api-key=…&reseller-id=…` (**confirmado en vivo**;
  `reseller-id` es obligatorio, con el mismo valor que `auth-userid`) → `{"sellingcurrencysymbol":"<currency>",
"sellingcurrencybalance":<number>,"sellingcurrencylockedbalance":<number>}`. Disponible = saldo − bloqueado,
  acotado en 0, calculado en unidades exactas de 1e-6 y redondeado HACIA ABAJO al centavo; los tres campos son
  obligatorios (cualquier otra cosa falla cerrado). La moneda se compara con `OT_RC_REPORTED_CURRENCY_LABEL`
  (por defecto `OT_RC_ACCOUNT_CURRENCY`; `rc_currency_mismatch`) y los montos se leen en la moneda de la cuenta
  (§0). Las credenciales viajan en la query string (como documenta el proveedor): las URL y las query
  strings nunca se registran en el log (los logs llevan `op`, el estado HTTP y solo un código de motivo — probado
  en las rutas de éxito, error HTTP, timeout y fallo de parseo), y el proxy de reenvío (§9a) solo ve el destino
  del CONNECT.
- `POST {base}/api/gapps/{region}/add.json` (cuerpo de formulario: `auth-userid`, `api-key`, `domain-name`,
  `months`, `no-of-accounts`, `customer-id`, `plan-id`, `invoice-option=NoInvoice`, **`auto-renew=false`** —
  §14) → `entityid` (u `orderid`) como id del pedido en el proveedor; `sellingamount` (valor absoluto, moneda de la cuenta)
  como débito informado cuando está presente; `status: ERROR` / `actionstatus: Failed` → `rc_rejected`. Sin
  respuesta, 5xx o un cuerpo que no se puede parsear → `rc_unavailable`: el pedido puede existir en el proveedor, así que el
  pedido falla hacia una tarea del directorio y las personas revisan el proveedor antes que nada.
- **Pendiente de verificar** en el primer pedido real (la lectura de saldo está confirmada): que los parámetros de
  formulario del POST se acepten, qué significa `sellingamount` (signo, moneda) y si la respuesta informa el
  estado de renovación automática, y cómo. Ajustar `parseRcAddOrder` si hace falta antes de definir
  `OT_RC_ENABLED=true` en producción.

## 11. Modos de fallo

| Fallo                                                          | Comportamiento                                                                                          |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Saldo del proveedor reseller ilegible (cotización)             | pending_balance + aviso; registrado `rc_balance_unavailable`                                            |
| Saldo del proveedor reseller ilegible (activación)             | awaiting_balance + alertas                                                                              |
| Saldo del proveedor reseller ilegible (liberación)             | no se activa nada, HTTP 503 / `status: rc_unavailable`                                                  |
| El proveedor reseller rechaza el pedido o no responde a tiempo | `failed` + tarea `provisioning_failure`, reserva liberada, `rc_debit_failed`                            |
| Segundo webhook / avance / liberación                          | transiciones protegidas + `rc_order_attempt` único: nunca un segundo pedido en el proveedor             |
| Existe la fila de intento, el pedido vuelve a la cola          | retenido (`rc_order_already_attempted`), nunca se vuelve a comprar automáticamente                      |
| Cotizaciones / liberaciones concurrentes                       | serializadas en la fila del estado de saldo (`FOR UPDATE`), pedidos bloqueados `FOR UPDATE SKIP LOCKED` |
| Endpoint del webhook caído                                     | un reintento, luego se registra; la ruta del dinero no se ve afectada                                   |
| Correo de Finanzas no definido / Resend caído                  | log de advertencia; el pedido sigue esperando; la verificación de SLA sigue corriendo                   |
| Avalanchas de alertas                                          | saldo bajo ≤ 1 cada 12 h; SLA una vez por pedido; alerta de espera una vez por entrada                  |
| Proxy no definido en producción                                | ninguna llamada directa; `rc_proxy_not_configured`; pending/awaiting; alerta ≤ 1 cada 12 h              |
| Proxy caído / credenciales incorrectas                         | `rc_unavailable` (red): las mismas rutas de falla cerrada; no se registra nada sobre el proxy           |
| Saldo con una etiqueta de moneda inesperada                    | `rc_currency_mismatch`: tratado como ilegible (pending/awaiting), registrado                            |
| Tipo de cambio guardado con más de 72 h                        | igual se aplica (las ventas siguen); correo + webhook `rc.fx_rate.stale` ≤ 1 cada 12 h                  |
| El proveedor reseller informa la renovación automática ACTIVA  | el pedido queda activo; tarea `escalation` por pedido; alerta ≤ 1 cada 12 h; las personas la apagan     |
| Falla la notificación de cambio de topes                       | se registra; el cambio queda confirmado (las notificaciones van desacopladas)                           |

## 12. Brechas abiertas y supuestos

- El formato de respuesta del alta de pedido no está verificado (ver §10); la lectura de saldo está confirmada.
- No se llama a ningún endpoint del proveedor reseller para apagar la renovación automática después (no hay una forma documentada
  y verificada): las personas lo hacen en el panel del proveedor (§14).
- La tabla de costos y el tipo de cambio interno USD→BOB del proveedor reseller pueden apartarse del tipo de cambio del BCB usado
  para los topes: los topes son un freno de gasto en USD convertido al tipo de cambio oficial, no una declaración
  de los precios del proveedor. La configuración de cuentas de administrador/cliente en el proveedor, la lista de IP permitidas y la
  operación del propio proxy de reenvío están fuera de alcance; el proxy no debe registrar líneas de petición ni
  cuerpos.
- Un único id de cliente del proveedor reseller para todos los pedidos (`OT_RC_CUSTOMER_ID`); no se modelan cuentas del proveedor por
  cliente.
- Los feriados no están en el calendario hábil.
- No hay reintento automático de pedidos fallidos en el proveedor reseller; no hay conciliación contra facturas/transacciones del proveedor
  más allá de los totales del libro mayor (el estado de cuenta del proveedor sigue siendo la fuente de verdad).
- El texto del aviso dice "sábados hasta las 16:00" textualmente aunque cambie `OT_BUSINESS_HOURS_SATURDAY`.
- El aviso de licencia activa por WhatsApp se envía solo cuando Meta aprobó la plantilla `service_activated` y
  `LICENSE_ACTIVE_WA_TEMPLATE` está configurada ([automatic-sale.es.md](automatic-sale.es.md)).
- La venta automática de punta a punta, paso a paso, y los puntos que aún requieren una decisión del dueño:
  [automatic-sale.es.md §3–4](automatic-sale.es.md).
- Las filas `manual_adjustment` del libro mayor todavía no tienen comando del directorio.

## 13. Administración de topes y tipo de cambio (en base de datos, auditada)

Los topes son política del negocio en **USD**; la billetera del proveedor reseller está en **BOB**. El tipo de cambio USD/BOB
guardado (tipo de cambio oficial del BCB, actualizado una vez por día hábil por el agente CEO — runbook
[docs/runbooks/cambiar-limites-rc.md](runbooks/cambiar-limites-rc.md)) los convierte en cada verificación.

**Valores efectivos.** Topes: la fila `rc_limits` si existe (un aumento temporal vencido se lee como sus valores
permanentes), si no `OT_RC_MAX_ORDER_USD` / `_DAY_USD`; acotados a `OT_RC_LIMITS_CEILING_*` (registrado
`rc_limits_clamped_to_ceiling`). Tipo de cambio: la fila `rc_fx_rate` para `USD/<account currency>` si existe,
si no `OT_RC_FX_USD_BOB_FALLBACK`. Un tipo de cambio con más de 72 h (según `updated_at`) **se sigue aplicando**
— las ventas nunca se bloquean — pero dispara `rc.fx_rate.stale` (correo + webhook, ≤ 1 cada 12 h); la
antigüedad se verifica al cotizar, al activar, al liberar, en el temporizador de 5 minutos y en cada GET.
Cotización, activación y liberación leen los topes efectivos a través de `RcLimitsService` con una caché de
≤ 5 s, invalidada por cada cambio en el proceso (las otras réplicas convergen en 5 s): **un cambio se aplica sin
reiniciar ni redesplegar**.

**Los cambios** se ejecutan bajo el bloqueo del estado de saldo en una sola transacción junto con su fila de
auditoría; son idempotentes por `request_id` (mismo contenido → el resultado original con `replayed: true`;
contenido distinto → 409 `request_id_conflict`); `dry_run` valida y calcula pero no guarda nada. Después del
commit, desacoplado: correo a Finanzas a `OT_FINANCE_ALERT_EMAIL` + webhook (`rc.limits.changed`,
`rc.limits.reverted`, `rc.fx_rate.changed`); una notificación fallida nunca revierte el cambio. Una confirmación
del mismo tipo de cambio se audita y renueva la antigüedad sin notificación.

### Endpoints

Existen solo con `OT_RC_ENABLED=true` **y** `OT_RC_LIMITS_ADMIN_TOKEN` definido (si no, 404; `/admin/rc/fx-rate`
también responde 404 cuando la moneda de la cuenta es USD). `Authorization: Bearer <OT_RC_LIMITS_ADMIN_TOKEN>` —
un token propio: el token de liberación se rechaza aquí (401) y este token se rechaza en
`/admin/rc/release-pending`; la configuración rechaza valores iguales. Comparación en tiempo constante; límite de
tasa por IP **antes** de la autenticación (`OT_RC_LIMITS_RATE_PER_MINUTE`, por defecto 10, compartido por ambas
rutas); cuerpos JSON estrictos ≤ 2 KB; el token nunca se devuelve ni se registra en el log. Errores:
`{ "error": "<code>", "message": "…" }` — 400 de validación (`invalid_json`; `invalid_body` con `fields` que
lista solo nombres de campo y códigos de problema, nunca valores), 401 `unauthenticated`, 404 `not_found` (el CLI
informa `fx_not_applicable` cuando la moneda de la cuenta es USD), 405 `method_not_allowed`, 409
`request_id_conflict` / `fx_change_too_large`, 413 `payload_too_large`, 429 `rate_limited`.

`GET /admin/rc/limits` →

```json
{
  "currency": "BOB",
  "limits": { "currency": "USD", "max_order_usd": "<order-cap-usd>", "max_day_usd": "<day-cap-usd>", "source": "env_default | db",
              "effective_until": null, "reverts_to": null, "clamped_to_ceiling": false },
  "fx": { "pair": "USD/BOB", "rate": "<rate>", "source": "db | env_fallback", "source_url": "https://www.bcb.gob.bo/",
          "rate_date": "YYYY-MM-DD", "updated_at": "ISO", "age_hours": 3, "stale": false },
  "caps": { "currency": "BOB", "order_cap_account_currency": "<order-cap-bob>", "day_cap_account_currency": "<day-cap-bob>" },
  "ceilings": { "currency": "USD", "max_order_usd": "<order-ceiling-usd>", "max_day_usd": "<day-ceiling-usd>" },
  "audit": [ { "id": "…", "request_id": "…", "kind": "limits", "old_value": {…}, "new_value": {…}, "forced": false,
               "effective_until": null, "requested_by": "…", "reason": "…", "actor": "admin_endpoint", "created_at": "ISO" } ]
}
```

Cuerpo de `POST /admin/rc/limits` (al menos un monto; los montos son USD, cadena decimal o número, > 0,
≤ 2 decimales, sin exponente):

```json
{
  "max_order_usd": "<new-order-cap-usd>",
  "max_day_usd": "<day-cap-usd>",
  "effective_until": "YYYY-MM-DDT22:00:00-04:00",
  "reason": "…",
  "requested_by": "<owner> via CEO agent",
  "request_id": "lim-YYYY-MM-DD-1",
  "dry_run": true
}
```

Reglas: se combina con los valores actuales, pedido ≤ día, ≤ techos (`above_ceiling`), valores sin cambios →
`no_change`; `effective_until` (opcional) en el futuro y ≤ 30 días adelante — un cambio **temporal** que vuelve
automáticamente a los valores permanentes anteriores en la primera lectura posterior (una fila de auditoría
`limits_revert_expired`, `rc.limits.reverted`); `reason` 1–500, `requested_by` 1–120, `request_id`
`[A-Za-z0-9._:-]{1,100}` (se genera si falta). Códigos: `invalid_amount`, `amount_required`,
`order_exceeds_day`, `above_ceiling`, `no_change`, `invalid_effective_until`, `invalid_reason`,
`invalid_requested_by`, `invalid_request_id`. Respuesta:

```json
{
  "status": "ok | dry_run",
  "replayed": false,
  "request_id": "lim-…",
  "audit_id": "rcadm_… | null",
  "currency": "USD",
  "old": {
    "max_order_usd": "<order-cap-usd>",
    "max_day_usd": "<day-cap-usd>",
    "effective_until": null,
    "source": "env_default"
  },
  "new": { "max_order_usd": "<new-order-cap-usd>", "max_day_usd": "<day-cap-usd>", "effective_until": null },
  "effective_caps": {
    "currency": "BOB",
    "fx_rate": "<rate>",
    "order_cap": "<order-cap-bob>",
    "day_cap": "<day-cap-bob>"
  }
}
```

`GET /admin/rc/fx-rate` → `pair, rate, source, source_url, rate_date, updated_at, age_hours, stale,
stale_after_hours (72), max_change_pct (10), bounds {min, max}, fallback_rate, effective_caps, audit[]` (los
últimos 10).

Cuerpo de `POST /admin/rc/fx-rate`:

```json
{
  "currency_pair": "USD/BOB",
  "rate": "<rate>",
  "source_url": "https://www.bcb.gob.bo/…",
  "rate_date": "YYYY-MM-DD",
  "requested_by": "CEO agent (pre-authorized daily update)",
  "reason": "BCB official rate of the day",
  "request_id": "fx-YYYY-MM-DD",
  "dry_run": false,
  "force": false
}
```

Reglas: solo `USD/<account currency>` (`invalid_pair`); tipo de cambio > 0 con ≤ 6 decimales (`invalid_rate`) y
dentro de `OT_RC_FX_MIN`..`OT_RC_FX_MAX` incluso con force (`rate_out_of_bounds`); `source_url` https,
≤ 300 caracteres, sin credenciales, **nunca la abrimos nosotros** (`invalid_source_url`); `rate_date` una fecha
real, no futura y con no más de 7 días de antigüedad (La Paz) (`invalid_rate_date`); un cambio de más de ±10 %
respecto del tipo de cambio guardado (o del respaldo) → 409 `fx_change_too_large` salvo que haya `force: true`
**y** un motivo de ≥ 20 caracteres (`force_reason_too_short`); la fila de auditoría lleva entonces
`forced = true`. Respuesta: `status, replayed, request_id, audit_id, pair, old {rate, source, source_url,
rate_date}, new {rate, source_url, rate_date}, change_pct, forced, effective_caps`.

CLI (credencial del directorio, el mismo servicio, auditoría `actor = cli`): `pnpm rc:limits get | set
[--order <usd>] [--day <usd>] --reason "…" --requested-by "…" [--until ISO] [--dry-run] [--request-id X]` (al
menos uno de `--order` / `--day`) y `pnpm rc:fx get | set --rate <rate> --source-url https://… --rate-date
YYYY-MM-DD --reason "…" --requested-by "…" [--pair USD/BOB] [--force] [--dry-run] [--request-id X]`. Las opciones
desconocidas o repetidas se rechazan.

### Auditoría (`rc_admin_audit`, migración 009)

Una sola tabla de solo anexado para ambos tipos (UPDATE/DELETE/TRUNCATE rechazados por trigger): `id`, `seq`,
`request_id` UNIQUE, `kind` (`limits | fx_rate | limits_revert_expired`), `old_value` / `new_value` jsonb
(topes: `{"currency":"USD","max_order_usd":"<usd>","max_day_usd":"<usd>","effective_until":null,…}`; tipo de
cambio: `{"pair":"USD/BOB","rate":"<rate>","source_url":…,"rate_date":…}`), `forced`, `effective_until`,
`requested_by` (≤ 120), `reason` (≤ 500, obligatorio), `actor` (`admin_endpoint | cli | migration | system`),
`request_hash` (sha256 de la petición normalizada, detección de repeticiones), `created_at`. Las ejecuciones
`dry_run` nunca se guardan. `rc_limits` (una sola fila, unidades menores de USD, CHECK pedido ≤ día, valores
permanentes anteriores mientras hay uno temporal) y `rc_fx_rate` (una fila por par, `numeric(12,6)`) apuntan a la
fila de auditoría de su último cambio. La 009 no siembra ningún tipo de cambio: una instalación nueva usa
`OT_RC_FX_USD_BOB_FALLBACK` (obligatorio en producción) hasta el primer `rc:fx set`. Las instalaciones migradas
antes de la limpieza del repositorio público conservan la fila que sembraba una versión anterior de la 009 (fila
de auditoría con `requested_by=seed`, `actor=migration`); ver CHANGELOG ("superseded checksums").

**Rollback**: hacer POST con los valores anteriores (están en `GET` → `audit[].old_value`), o usar
`effective_until` para los cambios pensados como temporales. Nada se edita nunca en la auditoría.

## 14. La renovación automática siempre está apagada

El proveedor reseller renueva automáticamente los pedidos de Workspace por defecto, cobrando de nuestra billetera antes del
vencimiento (7 días antes para plazos de menos de 3 meses, 30 días antes en los demás casos). Eso compraría sin un
pedido pagado. Por eso **toda llamada de pedido al proveedor envía `auto-renew=false`** (probado sobre el cuerpo de la
petición; la llamada gapps `add.json` es la única llamada que crea o modifica pedidos que hace el adaptador). Si
una respuesta del proveedor informa el estado de renovación automática (`autorenew`, `auto-renew`, `isautorenew`,
`auto_renew`, sin importar mayúsculas) y no es claramente falso, se trata como ACTIVA: el pedido queda activo (fue
pagado y comprado), se registra una tarea del directorio `escalation` con motivo `rc_autorenew_on` por pedido en
la transacción de aprovisionamiento, y Finanzas recibe un correo + webhook `rc.order.autorenew_on` (≤ 1 cada
12 h). El sistema no llama a ningún endpoint del proveedor para cambiar esa opción (no hay ninguno con una forma
documentada y verificada): las personas la apagan en el panel del proveedor. Nuestra propia tabla de suscripciones
mantiene `auto_renew = false` por restricción (cuentas de clientes).
