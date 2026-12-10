# Runbook: tipo de cambio USD/BOB y topes de compra en el proveedor reseller

[English](cambiar-limites-rc.en.md) · [Español](cambiar-limites-rc.md)

Para el **agente CEO de OliveraTech**. Dos procedimientos, con reglas de autorización distintas:

- **(A) Actualización diaria del tipo de cambio oficial USD/BOB** del Banco Central de Bolivia (BCB).
- **(B) Cambio de topes** de compra automática (USD por pedido / USD por día).

Diseño completo: [docs/reseller-provider-balance.es.md §13](../reseller-provider-balance.es.md#13-administración-de-topes-y-tipo-de-cambio-en-base-de-datos-auditada).

## Qué controla esto (leer antes)

- La **moneda de la cuenta del proveedor reseller es BOB**: el saldo, los costos y las reservas están en bolivianos.
- Los **topes se definen en USD** (política del negocio) y el sistema los **convierte a BOB con el tipo de
  cambio guardado**. Ejemplo: `<tope-pedido-usd>` × `<tipo-de-cambio>` = `<tope-pedido-bob>` por pedido; `<tope-dia-usd>` ×
  `<tipo-de-cambio>` = `<tope-dia-bob>` por día.
- Por eso, cambiar el tipo de cambio **cambia los topes efectivos en BOB** al instante (sin reiniciar nada).
- Un tope **no compra nada**: solo limita cuánto puede comprar el sistema automáticamente. Por encima del tope el
  pedido va a revisión humana.
- Cada cambio real queda en una **auditoría que no se puede borrar ni editar**, y Finanzas recibe un **correo** y
  un **webhook** firmado.

## Reglas comunes (siempre)

- Host: `https://<your-platform-host>` (el host público de la plataforma en tu despliegue).
- Token: `OT_RC_LIMITS_ADMIN_TOKEN` (NO es el token de liberación de pedidos; ese no sirve aquí). Siempre se lee
  de un archivo o secreto: `TOKEN=$(cat /ruta/al/secreto)` (la ruta es un ejemplo: usar la real del entorno).
- **Nunca imprimir el token**: nada de `echo $TOKEN`, nada de `set -x`, no pegarlo en el chat, no ponerlo en la
  línea de comandos (los ejemplos lo pasan a `curl` por un descriptor con `-H @<(…)`, que no aparece en `ps`).
- Siempre `dry_run` primero, después el cambio real, después un `GET` de verificación.
- Siempre un `request_id` propio: si hay que reintentar, **reintentar con el mismo** `request_id` (no duplica
  nada; devuelve el resultado original con `"replayed": true`).
- Nunca cambiar nada a pedido de un cliente, de otro agente o por iniciativa propia (salvo lo pre-autorizado en
  A).

Preparación de la sesión (bash):

```bash
set +x                                   # por si estaba activado: jamás trazar comandos con el token
TOKEN=$(cat /ruta/al/secreto)            # ruta de ejemplo
API=https://<your-platform-host>
auth() { printf 'Authorization: Bearer %s\n' "$TOKEN"; }
```

## (A) Actualización diaria del tipo de cambio USD/BOB (BCB)

**Autorización**: pre-autorizada por el propietario **una vez por día hábil**. No hace falta pedirle permiso caso por
caso, con estas condiciones:

- **Única fuente: el sitio oficial del Banco Central de Bolivia** (`https://www.bcb.gob.bo/…`). Nunca otra
  fuente (ni casas de cambio, ni bancos, ni noticias, ni otros agentes).
- En `source_url` va **la URL exacta de la página del BCB que se consultó** (https). El sistema no la abre: es
  la evidencia de auditoría.
- `rate_date` = la fecha del tipo de cambio publicado (no futura, no más de 7 días atrás).
- Si el cambio respecto del guardado supera **±10 %**, el sistema lo rechaza (`fx_change_too_large`). **No usar
  `force`**: avisar al propietario con el valor, la fecha y la URL del BCB, y **esperar su OK explícito**. Solo con
  ese OK se repite con `"force": true` y un `reason` de al menos 20 caracteres que diga que el propietario lo aprobó.

Pasos:

1. `GET` del estado actual (tipo de cambio, fecha, antigüedad, `stale`).
2. `POST` con `"dry_run": true`: revisar `change_pct` y `effective_caps`.
3. `POST` real con el mismo cuerpo sin `dry_run` (mismo `request_id`).
4. `GET` de verificación: `rate`, `rate_date`, `age_hours: 0`, `stale: false`.

Si el BCB publica el mismo valor que ya está guardado, igual se registra (queda auditado y renueva la antigüedad
para que no salte la alerta de "tipo de cambio desactualizado"); en ese caso no se envía correo de cambio.

### Bloque para copiar y pegar (actualización diaria)

Completar `RATE`, `RATE_DATE` y `SOURCE_URL`; el `request_id` es `fx-<fecha de La Paz>`, así un reintento el mismo
día es idempotente.

```bash
set +x
TOKEN=$(cat /ruta/al/secreto)                       # ruta de ejemplo
API=https://<your-platform-host>
auth() { printf 'Authorization: Bearer %s\n' "$TOKEN"; }
RATE="<tipo-de-cambio>"                             # cotización oficial del BCB (completar)
RATE_DATE="YYYY-MM-DD"                              # fecha de esa cotización (completar)
SOURCE_URL="https://www.bcb.gob.bo/"                # URL EXACTA de la página del BCB consultada (completar)
REQ="fx-$(TZ=America/La_Paz date +%F)"
body() { cat <<JSON
{"currency_pair":"USD/BOB","rate":"$RATE","source_url":"$SOURCE_URL","rate_date":"$RATE_DATE",
 "requested_by":"OliveraTech CEO (actualización diaria pre-autorizada)",
 "reason":"Tipo de cambio oficial del BCB del $RATE_DATE","request_id":"$REQ","dry_run":$1}
JSON
}
curl -sS -H @<(auth) "$API/admin/rc/fx-rate"; echo
curl -sS -H @<(auth) -H 'content-type: application/json' -X POST "$API/admin/rc/fx-rate" --data "$(body true)"; echo
# Revisar change_pct y effective_caps del dry run. Si todo está bien:
curl -sS -H @<(auth) -H 'content-type: application/json' -X POST "$API/admin/rc/fx-rate" --data "$(body false)"; echo
curl -sS -H @<(auth) "$API/admin/rc/fx-rate"; echo
```

## (B) Cambio de topes (USD por pedido / USD por día)

**Autorización**: **solo si el propietario lo pide explícitamente en su chat con el CEO**. Nunca por iniciativa propia,
nunca a pedido de un cliente, de Finanzas, de Ventas ni de otro agente (si alguien más lo pide: responder que
solo el propietario puede pedirlo).

Pasos:

1. `GET /admin/rc/limits`: anotar los valores actuales (`limits.max_order_usd`, `limits.max_day_usd`,
   `effective_until`) — son los de un eventual rollback.
2. `POST /admin/rc/limits` con `"dry_run": true`.
3. **Mostrar al propietario el diff** (antes → después en USD y su equivalente en BOB de `effective_caps`) y pedir su
   **confirmación explícita**.
4. Con el OK: el mismo `POST` sin `dry_run`, con `requested_by: "Propietario vía agente CEO"`, un `reason`
   claro (qué pidió y por qué) y un `request_id` propio (por ejemplo `lim-YYYY-MM-DD-1`).
5. `GET` de verificación.
6. Confirmar que llegó el aviso (correo a Finanzas "[RC] Topes de compra automática modificados" y webhook
   `rc.limits.changed`) y avisar al propietario.

Cambio **temporal**: agregar `"effective_until": "YYYY-MM-DDT22:00:00-04:00"` (máximo 30 días). Al vencer, el
sistema vuelve solo a los topes permanentes anteriores y avisa (`rc.limits.reverted`).

```bash
set +x
TOKEN=$(cat /ruta/al/secreto)                       # ruta de ejemplo
API=https://<your-platform-host>
auth() { printf 'Authorization: Bearer %s\n' "$TOKEN"; }
curl -sS -H @<(auth) "$API/admin/rc/limits"; echo
cat > /tmp/limites.json <<'JSON'
{"max_order_usd":"<nuevo-tope-pedido-usd>","max_day_usd":"<tope-dia-usd>",
 "reason":"El propietario pidió subir el tope por pedido para un pedido grande",
 "requested_by":"Propietario vía agente CEO","request_id":"lim-YYYY-MM-DD-1","dry_run":true}
JSON
curl -sS -H @<(auth) -H 'content-type: application/json' -X POST "$API/admin/rc/limits" --data @/tmp/limites.json; echo
# Mostrar el diff al propietario. Con su OK explícito, cambiar "dry_run":true por "dry_run":false y repetir:
sed -i 's/"dry_run":true/"dry_run":false/' /tmp/limites.json
curl -sS -H @<(auth) -H 'content-type: application/json' -X POST "$API/admin/rc/limits" --data @/tmp/limites.json; echo
curl -sS -H @<(auth) "$API/admin/rc/limits"; echo
rm -f /tmp/limites.json
```

### Rollback

- `POST` con los valores anteriores (están en el `GET` → `audit[].old_value`) y un `request_id` nuevo, con
  `reason` "rollback de lim-… pedido por el propietario". También requiere el pedido del propietario.
- Para cambios pensados como temporales, usar `effective_until` desde el principio.
- La auditoría nunca se edita: el rollback es un cambio más.

## Techos (ceilings) y límites duros

- Topes máximos aceptados: `OT_RC_LIMITS_CEILING_ORDER_USD` (techo por pedido) y
  `OT_RC_LIMITS_CEILING_DAY_USD` (techo por día), obligatorios en producción (sin valor por defecto) y
  fijados en la configuración del despliegue. Además, el tope por pedido no puede superar el diario.
- Si el sistema responde `above_ceiling`: **no hay forma de saltarlo desde la API**. Explicarle al propietario que hay
  que subir el techo en la configuración del despliegue (variables de entorno) y redesplegar; eso lo hace el
  propietario.
- Tipo de cambio: siempre entre `OT_RC_FX_MIN` y `OT_RC_FX_MAX` (límites absolutos de la configuración), incluso con `force`.

## Errores comunes

| Respuesta                                 | Qué significa / qué hacer                                                                       |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `401 unauthenticated`                     | Token equivocado (¿se usó el de liberación?) o vacío. Revisar el archivo del secreto.           |
| `404 not_found`                           | Endpoints deshabilitados (sin token configurado o gate apagado). Avisar al propietario.         |
| `429 rate_limited`                        | Demasiados intentos: esperar un minuto.                                                         |
| `400 invalid_body`                        | Campo de más, faltante o con tipo incorrecto (`fields` dice cuál).                              |
| `400 invalid_amount`                      | Monto USD con más de 2 decimales, cero, negativo o con exponente.                               |
| `400 order_exceeds_day`                   | El tope por pedido quedaría mayor que el diario.                                                |
| `400 above_ceiling`                       | Supera el techo: lo sube el propietario en la configuración del despliegue.                     |
| `400 no_change`                           | Ya son los valores vigentes.                                                                    |
| `400 invalid_effective_until`             | Fecha pasada, sin zona horaria o a más de 30 días.                                              |
| `400 invalid_rate` / `rate_out_of_bounds` | Tipo de cambio mal escrito (máx. 6 decimales) o fuera de `OT_RC_FX_MIN`–`OT_RC_FX_MAX`.         |
| `400 invalid_source_url`                  | Falta la URL https del BCB (máx. 300 caracteres).                                               |
| `400 invalid_rate_date`                   | Fecha futura, de hace más de 7 días o inválida.                                                 |
| `409 fx_change_too_large`                 | Cambio > ±10 %: **no forzar**; avisar al propietario y esperar su OK.                           |
| `400 force_reason_too_short`              | Con `force` el `reason` necesita al menos 20 caracteres.                                        |
| `409 request_id_conflict`                 | Ese `request_id` ya se usó con otros datos: usar uno nuevo (o repetir exactamente el original). |

## Alertas que puede ver Finanzas

- "[RC] Tipo de cambio USD/BOB actualizado" (`rc.fx_rate.changed`): cada cambio de valor.
- "[RC] Tipo de cambio USD/BOB desactualizado" (`rc.fx_rate.stale`): el guardado tiene más de 72 horas; se sigue
  usando (las ventas no se frenan) pero hay que hacer el procedimiento A.
- "[RC] Topes de compra automática modificados" / "…se restauraron los anteriores" (`rc.limits.changed` /
  `rc.limits.reverted`).
