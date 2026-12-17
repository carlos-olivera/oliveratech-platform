# Runbook: códigos de descuento de un solo uso

[English](discount-codes.md) · [Español](discount-codes.es.md)

Para el **dueño** (o quien él delegue). Los códigos los crea una persona con el endpoint de administración; los
agentes solo pueden aplicar un código que el cliente les da, justo antes del QR. Pedido del dueño, 16 dic 2026.

## Cómo funciona un código (leer primero)

- Un código es **alfanumérico** (A–Z, 0–9, de 3 a 64 caracteres). Se guarda **normalizado** (sin espacios a los
  lados, en mayúsculas): `demo123`, `Demo123` y `DEMO123` son el mismo código; un duplicado se rechaza (`409`).
- Está asociado a **una compra exacta**: producto (`workspace`), plan (p. ej. `ws-starter`), plazo en meses (p. ej.
  `12` = anual) y cantidad de usuarios (`seats`). Los cuatro deben coincidir exactamente con la cotización.
- Reemplaza el total de la cotización por un **total final fijo en Bs, IVA incluido** (`final_total_bs`), como todos
  los precios. Se acepta cualquier total (al menos Bs 0,01 por usuario). Si no se divide exacto entre la cantidad de
  usuarios, la factura lleva dos ítems con el mismo código de producto: p. ej. 3 usuarios, `1000.00` → 2 × Bs 333,33
  - 1 × Bs 333,34 = Bs 1.000,00 (las cantidades suman los usuarios y los subtotales el total cobrado).
- Es de **un solo uso**: cuando el agente lo aplica queda **reservado** para ese pedido; el **pago verificado**
  (webhook firmado) lo marca **usado**. Si la cotización vence sin QR, el QR vence, el cobro falla o se cancela, o el
  cliente lo quita, la reserva se **libera** y el código vuelve a estar activo. Un código reservado por un cliente
  no lo puede aplicar otro.
- El agente pregunta «¿Tienes un código de descuento?» justo antes del QR. Después del QR no se aplica ningún código.
- Desde el 17 dic 2026 la pregunta la **exige el código**: el `issue_charge` de un agente rechaza el primer QR de una
  cotización sin código con `discount_step_required` (no se cobra nada ni se llama al proveedor de pasarela de pagos;
  `customer_message` = «¿Tienes un código de descuento?») hasta que el paso quede resuelto: un código aplicado
  (`apply_discount_code`), quitado (`remove_discount_code`) o el «no» del cliente (`decline_discount_code`). Un código
  fallido (no válido, usado, de otra compra) no lo resuelve; el límite de intentos y «no mejora el total» sí (la compra
  sigue con el total de la cotización). El momento se guarda en `quotes.discount_step_done_at` (migración 016). No se
  bloquea: una cotización que ya tiene un cobro (volver a mostrar su QR, reintentar tras un rechazo) ni la renovación
  desde el portal «Mi cuenta» (el cliente paga desde su cuenta: sin conversación ni campo de código).
- El QR, la factura (usuarios × precio unitario con descuento; dos ítems si el total no se divide exacto) y el libro contable usan el total con
  descuento. La compra en el proveedor reseller (plan, usuarios, plazo) y su costo no cambian.
- Los valores de los códigos se ven **solo** aquí (endpoint de administración y tabla `discount_codes`). Nunca
  aparecen en logs, respuestas de agentes, tareas del directorio ni analítica. No pegues códigos reales en chats,
  tickets, el repositorio ni la documentación.

## Reglas comunes

- Token: `OT_DISCOUNT_ADMIN_TOKEN` (propio; los tokens de administración del proveedor reseller no sirven aquí).
  Léelo de un archivo o secreto, nunca lo imprimas ni lo pongas en la línea de comandos.
- Sin `OT_DISCOUNT_ADMIN_TOKEN` los endpoints no existen (`404`). Hay un límite por IP
  (`OT_DISCOUNT_ADMIN_RATE_PER_MINUTE`, 10 por defecto) antes de la autenticación.
- Los ejemplos usan valores **ficticios** (`FAKE1`, `DEMO123`). Usa tu código real solo en la petición real.

Preparación de la sesión (bash):

```bash
set +x                                    # nunca trazar comandos que llevan el token
ADMIN_TOKEN=$(cat /ruta/al/secreto)       # ruta de ejemplo
PLATFORM_URL=https://<host-de-tu-plataforma>
auth() { printf 'Authorization: Bearer %s\n' "$ADMIN_TOKEN"; }
```

## Crear un código

```bash
curl -sS -X POST "$PLATFORM_URL/admin/discount-codes" -H @<(auth) -H 'Content-Type: application/json' \
  -d '{"code":"FAKE1","plan":"ws-starter","term_months":12,"seats":3,"final_total_bs":"<total, p. ej. 999.99>","note":"<quién/por qué>"}'
```

Responde `201` con el código guardado: `id` (`dsc_…`), `code` (normalizado), `plan`, `term_months`, `seats`,
`final_total_bs`, `status: "active"`. Errores (`400` salvo indicación; nunca se repiten los valores): `invalid_code`,
`invalid_plan`, `term_not_supported` (con `supported_terms_months`), `invalid_seats`, `invalid_amount` (menos de Bs 0,01 por usuario),
`invalid_body` (solo nombres de campos), `duplicate_code`
(`409`). Campos opcionales: `product_type` (por defecto `workspace`), `note` (≤ 500 caracteres), `created_by`.

## Listar y consultar

```bash
curl -sS "$PLATFORM_URL/admin/discount-codes?status=active" -H @<(auth)     # status: active|reserved|used|disabled
curl -sS "$PLATFORM_URL/admin/discount-codes/dsc_<id>" -H @<(auth)          # un código + su auditoría
```

Prefiere el `id` en la ruta: los proxys pueden registrar rutas, y un código en una URL es un lugar más donde queda
escrito. La vista de un código incluye `reserved_order_id` / `reserved_at`, `used_order_id` / `used_at` y `events`
(`created`, `reserved`, `released` con motivo, `used`, `disabled`, intentos `rejected` sin el valor intentado,
`use_conflict`).

## Desactivar un código

```bash
curl -sS -X POST "$PLATFORM_URL/admin/discount-codes/dsc_<id>/disable" -H @<(auth) \
  -H 'Content-Type: application/json' -d '{"reason":"<motivo corto>"}'
```

- `active` → `disabled` (`200`).
- `used` → rechazado (`409 code_used`): un código usado es historia.
- `reserved` por un pedido **sin QR** → rechazado (`409 code_reserved`, con `reserved_order_id`) salvo que repitas
  con `{"force": true}` (o `?force=true`): se quita la reserva, esa cotización vuelve a su total normal y el código
  queda desactivado. Avisa al cliente si ya se le dijo el total con descuento.
- `reserved` por un pedido **con QR** → siempre rechazado (`409 code_reserved_with_qr`): ese QR todavía se puede
  pagar con el total con descuento. Espera a que venza (el código se libera) o se pague (el código queda usado).
- `disabled` → `409 already_disabled`.

## Qué escucha el cliente (respuestas del agente)

| Situación                                                 | Código                                  | Texto al cliente (resumen)                                                     |
| --------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------ |
| Aplicado                                                  | —                                       | «Listo, apliqué tu código. El total queda en Bs X (antes Bs Y), IVA incluido.» |
| Desconocido, mal escrito o desactivado                    | `discount_code_invalid`                 | la misma respuesta para los tres (nada que adivinar)                           |
| Ya usado / reservado por otro cliente                     | `discount_code_used`                    | «Ese código ya fue usado y es de un solo uso…»                                 |
| Otro plan, plazo o cantidad de usuarios                   | `discount_code_does_not_match_purchase` | «Ese código es válido solo para Google Workspace Starter anual de 3 usuarios.» |
| El QR ya se generó                                        | `discount_code_charge_already_issued`   | el código se aplica solo antes del QR                                          |
| 5 intentos fallidos (pedido/conversación; 10 por cliente) | `discount_code_rate_limited`            | no más intentos por 24 h; la compra sigue                                      |
| Se pidió el QR antes de resolver la pregunta              | `discount_step_required`                | «¿Tienes un código de descuento?» (no se cobra nada)                           |

## Problemas frecuentes

- **El cliente dice que el código no funcionó**: `GET …/dsc_<id>` y revisa `events`. Un evento `rejected` muestra el
  motivo (`does_not_match_purchase`, `reserved_elsewhere`, `used`, `disabled`…); si no hay ningún evento, el código
  nunca se escribió bien (los códigos desconocidos se registran sin id de código).
- **Un código sigue `reserved`**: el servidor libera cada 5 minutos las reservas que ya no sirven (cotización vencida
  sin QR, QR vencido, cobro fallido o cancelado). Si el pedido sigue abierto con un QR vigente, queda reservado a
  propósito.
- **Evento `use_conflict` / tarea `discount_code_conflict_on_payment`**: se pagó un pedido con el total con descuento
  después de que su reserva se liberó y otro pedido tomó el código. El pago es válido y se conserva; decide con el
  dueño si el segundo pedido mantiene el código (nada se devuelve automáticamente).
