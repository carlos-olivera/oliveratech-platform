# Canal: WhatsApp Cloud API (directo)

[English](whatsapp.md) · [Español](whatsapp.es.md)

Integración directa con la **WhatsApp Cloud API** de Meta: sin Twilio, sin BSP. Los mensajes entrantes llegan
a un webhook firmado, un puente determinista (`channel_gateway`, código y no un LLM) los registra, y el agente
de atención responde mediante MCP. Todo mensaje saliente pasa por la política de envío.

```mermaid
flowchart LR
  WA[Meta WhatsApp Cloud API] -- signed webhook --> WH[/GET+POST WHATSAPP_WEBHOOK_PATH/]
  WH -- verify X-Hub-Signature-256, store --> EV[(whatsapp_events)]
  EV -- async worker --> GW[ChannelGatewayService<br/>deterministic]
  GW --> CRM[(leads · threads · interactions)]
  GW --> Q[(channel_work_items)]
  AT[attention agent] -- MCP: list_pending_conversations / read_conversation --> Q
  AT -- MCP: send_message --> POL[send policy] --> OUT[WhatsAppOutbound] -- Graph API --> WA
  POL -- draft_for_approval --> BOARD[board CLI]
```

El canal está **desactivado por defecto** (`WHATSAPP_ENABLED=false`). Cuando está desactivado, la ruta del
webhook no existe (404) y no se envía nada por WhatsApp.

## 1. Configuración en Meta

1. Crea una app de Meta de tipo _Business_ con el producto **WhatsApp**, vinculada a tu cuenta de WhatsApp
   Business (WABA). Agrega el número de teléfono del negocio a la WABA y verifícalo. Un número que se usa con
   la Cloud API no puede estar activo en las apps móviles de WhatsApp o WhatsApp Business.
2. Crea un **usuario del sistema** con un token permanente que tenga `whatsapp_business_messaging` y
   `whatsapp_business_management` para la WABA. Este es `WHATSAPP_ACCESS_TOKEN`.
3. Copia el **id del número de teléfono** (`WHATSAPP_PHONE_NUMBER_ID`) y el **id de la WABA**
   (`WHATSAPP_WABA_ID`) desde WhatsApp Manager / la página _API setup_ de la app, y el **App Secret**
   (`WHATSAPP_APP_SECRET`) desde _App settings → Basic_.
4. Elige un **token de verificación** largo y aleatorio (`WHATSAPP_VERIFY_TOKEN`, ≥ 16 caracteres), por
   ejemplo `openssl rand -hex 24`.
5. Despliega con las variables de abajo y luego, en _WhatsApp → Configuration → Webhook_, define:
   - **Callback URL:** `https://<public-host><WHATSAPP_WEBHOOK_PATH>` (por defecto
     `https://<public-host>/webhooks/whatsapp`)
   - **Verify token:** el valor de `WHATSAPP_VERIFY_TOKEN`

   Meta llama a `GET …?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…`. El servidor devuelve el
   challenge (`200 text/plain`) solo si el token coincide; en caso contrario devuelve `403`.

6. **Suscribe el campo `messages`** del webhook de la WABA. Transporta tanto los mensajes entrantes como los
   estados de entrega.
7. Registra las plantillas de **utilidad** de §4 (categoría _Utility_, nunca _Marketing_) y espera su
   aprobación.
8. Prueba primero con el número de prueba de Meta. Usa solo números ficticios en pruebas, logs y tickets
   (p. ej. `+1 555 000 1111`).

## 2. Entorno

| Variable                        | Valor por defecto    | Notas                                                                                         |
| ------------------------------- | -------------------- | --------------------------------------------------------------------------------------------- |
| `WHATSAPP_ENABLED`              | `false`              | `true` requiere cada secreto/id de abajo; el arranque falla si falta alguno                   |
| `WHATSAPP_WEBHOOK_PATH`         | `/webhooks/whatsapp` | debe ser distinto de `/mcp`, `/healthz` y `WEBHOOK_PATH`                                      |
| `WHATSAPP_VERIFY_TOKEN`         | —                    | secreto, ≥ 16 caracteres, handshake GET                                                       |
| `WHATSAPP_APP_SECRET`           | —                    | secreto, clave HMAC para `X-Hub-Signature-256`                                                |
| `WHATSAPP_ACCESS_TOKEN`         | —                    | secreto, token de usuario del sistema para la Graph API                                       |
| `WHATSAPP_PHONE_NUMBER_ID`      | —                    | numérico; los lotes de otros números se ignoran                                               |
| `WHATSAPP_WABA_ID`              | —                    | numérico; también se usa para leer el estado de aprobación de la plantilla de licencia activa |
| `WHATSAPP_GRAPH_VERSION`        | `v27.0`              | versión de la Graph API (`vNN.0`); v27.0 era la vigente el 2026-12-05                         |
| `WHATSAPP_GRAPH_TIMEOUT_MS`     | `10000`              | por solicitud, 1000–30000                                                                     |
| `WHATSAPP_TEMPLATE_LANGUAGE`    | `es`                 | código de idioma de las plantillas registradas                                                |
| `WHATSAPP_MAX_BODY_BYTES`       | `262144`             | límite del cuerpo del webhook (413 por encima)                                                |
| `WHATSAPP_FREE_SERVICE_MONTHLY` | `1000`               | mensajes de servicio gratuitos por mes calendario                                             |
| `WHATSAPP_FREE_SERVICE_WARN_AT` | `800`                | umbral de aviso (≤ mensual)                                                                   |
| `LICENSE_ACTIVE_WA_TEMPLATE`    | vacío                | nombre de la plantilla de utilidad de licencia activa (p. ej. `service_activated`); ver §4    |

Guarda los secretos en el almacén de secretos del host. El token y los números de los destinatarios nunca se
registran en los logs.

## 3. Procesamiento de entrada

- **Primero la firma.** `POST` lee el cuerpo crudo (acotado), verifica
  `X-Hub-Signature-256: sha256=<HMAC-SHA256(app secret, raw body)>` en tiempo constante y devuelve `401` si
  el encabezado falta o es incorrecto. El JSON se analiza solo después de eso. No hay forma de saltarlo, ni
  siquiera en desarrollo.
- **Persistir y luego procesar.** La entrega verificada se minimiza (id de WhatsApp, id del mensaje, tipo,
  marca de tiempo, texto para los tipos de texto; sin nombre de perfil, pies de foto ni ids de medios) y se
  guarda en `whatsapp_events` (`event_key` = sha256 del cuerpo, así los reintentos de Meta se confirman con
  `200` y no se guardan dos veces) **antes** de la respuesta `200`. Un worker en el mismo proceso vacía la
  tabla (se activa con cada evento y cada 30 s), así que una caída después del `200` no pierde el evento. Una
  vez procesado (o tras fallar 5 veces, con una tarea `channel_alert` en el directorio (board)), los datos
  guardados se borran.
- **Por mensaje (deduplicado por `wamid`):** el puente busca o crea el lead por su id de WhatsApp (guardado
  como un identificador E.164, dato personal), reutiliza o abre el hilo de WhatsApp iniciado por el cliente,
  registra una interacción entrante **verificada**, adelanta el `last_inbound_at` del hilo a la marca de tiempo
  propia del mensaje (esto abre o renueva la ventana de 24 h) y abre o renueva el elemento de trabajo del hilo
  para el agente de atención.
- **Mensajes que no son de texto** (notas de voz/audio, imagen, video, documento, sticker, ubicación,
  contactos, …) se registran solo por su tipo; los medios no se descargan. El puente responde con el texto
  fijo `UNSUPPORTED_INBOUND_REPLY` (`src/domain/whatsapp.ts`), como máximo una vez por hilo cada 10 minutos:

  > Por ahora solo leemos texto; para hablar por voz usa el chat de la web.

  Las reacciones y los avisos del sistema se registran en silencio. No reciben respuesta ni elemento de
  trabajo, y no abren la ventana.

- **Nada que venga de WhatsApp puede confirmar un pago.** Una captura de pantalla, una imagen o un texto como
  "ya pagué" se guarda solo como dato de la conversación. Los pedidos pasan a pagados solo mediante el webhook
  verificado del proveedor de pagos. Una prueba lo comprueba, y una prueba estática comprueba que el código de
  WhatsApp nunca toca el estado de los pedidos, los cobros, los eventos de pago ni el libro mayor. Ante «ya
  pagué» el agente llama `get_order_status` (un pedido de este lead) o `find_my_order` (una compra hecha en la web o
  desde otro número: referencia del pedido + dominio, dominio + correo de contacto, o un código de un solo uso
  enviado por correo con `send_order_lookup_code`) y dice su `customer_message` palabra por palabra; nunca escala por
  su cuenta.
- **Datos de contacto antes del QR.** Después de la elección de factura el agente confirma el número de WhatsApp
  como celular de contacto (`set_contact_details` con `use_whatsapp_number=true`; el agente nunca escribe el número)
  y, mientras `OT_WA_REQUIRE_CONTACT_EMAIL=true` (por defecto), también pide un correo de contacto que el cliente ya
  use (nunca uno del dominio que está comprando): «Te enviaremos por correo la confirmación del pago y de tu
  licencia. ¿Usamos este número de WhatsApp como celular de contacto? Y pásame tu correo, por favor.» Con el
  indicador apagado: «¿Usamos este número de WhatsApp como celular de contacto? Si quieres, también puedes dejarme
  un correo.» Los datos se leen de vuelta («Anoto: correo {correo}[, celular {celular}]. ¿Es correcto?») y se
  registran con `customer_confirmed=true`; hasta entonces `issue_charge` se niega con `datos_contacto_faltantes` (su
  `details.customer_message` es el texto del canal; nunca se escala). Los textos al cliente nunca prometen un aviso
  por WhatsApp: la confirmación del pago y de la licencia va por correo mientras la plantilla de licencia activa no
  esté aprobada.

## 4. Envío

Los agentes responden con `send_message` (`kind: reply`, `thread_id`). Primero decide la política de envío y
luego `WhatsAppOutbound` vuelve a aplicar las reglas del canal en el momento de la entrega:

| Situación                                                               | Resultado                                                                                                        |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Respuesta dentro de la ventana de 24 h, hilo del cliente, nada riesgoso | `auto`, enviada como texto libre                                                                                 |
| Texto libre con la ventana cerrada (o sin mensaje entrante)             | `never` (`channel_free_text_outside_service_window`), sin llamada a la API                                       |
| Plantilla transaccional (`template_id`), dentro o fuera de la ventana   | `auto` como plantilla de utilidad de WhatsApp si el hilo fue iniciado por el cliente o hay opt-in                |
| Texto libre con montos, temas de dinero o legales, condiciones nuevas … | `draft_for_approval` → `pnpm board approve-draft` (se vuelve a comprobar: la ventana todavía debe estar abierta) |
| Cualquier mensaje `marketing`                                           | `never` (`channel_marketing_not_allowed`)                                                                        |

La ventana de 24 h es la ventana de atención al cliente de Meta, contada desde la marca de tiempo del último
mensaje del cliente (`window_open` / `window_expires_at` en las herramientas MCP). **No hay plantillas de
marketing**. El adaptador rechaza cualquier plantilla cuya categoría no sea `utility`, y un webhook de estado
facturado como `marketing` (Meta recategorizó una plantilla) abre una tarea `channel_alert` en el directorio.

Plantillas (regístralas en WhatsApp Manager con estos nombres, categoría **Utility**, idioma
`WHATSAPP_TEMPLATE_LANGUAGE`). Los parámetros del cuerpo los completa el código, en este orden:

| Plantilla                   | `{{1}}`             | `{{2}}`                   | `{{3}}`            | `{{4}}`      | `{{5}}`   |
| --------------------------- | ------------------- | ------------------------- | ------------------ | ------------ | --------- |
| `quote_summary`             | id de la cotización | producto × cantidad       | total (por código) | válida hasta | políticas |
| `charge_qr_link`            | monto               | enlace del QR (proveedor) | referencia         | vence el     |           |
| `quote_reminder`            | id de la cotización | válida hasta              |                    |              |           |
| `payment_confirmed`         | id del pedido       |                           |                    |              |           |
| `purchase_details`          | id del pedido       | producto × cantidad       | estado del pedido  |              |           |
| recordatorio de renovación¹ | dominio             | fecha de vencimiento      | enlace a Mi cuenta |              |           |
| licencia activa²            | nombre              | dominio                   | título del plan    | usuarios     |           |

¹ Nombre configurado en `RENEWAL_REMINDER_WA_TEMPLATE` (utilidad), enviado solo por el trabajo de
recordatorios 1 día antes del vencimiento y, por defecto, solo después de la aprobación del directorio
([customer-accounts.es.md](customer-accounts.es.md)).

² Nombre configurado en `LICENSE_ACTIVE_WA_TEMPLATE` (regístrala como `service_activated`, categoría **Utility**,
idioma `WHATSAPP_TEMPLATE_LANGUAGE`). La envía solo el código —una vez por pedido, cuando el pedido pasa a
`active` (activación inmediata después del pago o liberación de finanzas; [automatic-sale.es.md](automatic-sale.es.md))—,
nunca los agentes. `{{1}}` es la razón social de facturación del pedido; si no hay, el nombre legal del cliente;
si no, el nombre del lead; si no, `cliente`; `{{2}}` el dominio (`tu dominio` si falta); `{{3}}` el título del plan;
`{{4}}` la cantidad de usuarios. Cuerpo de ejemplo: «Hola EMPRESA FICTICIA S.R.L.: tu servicio Starter seat para
example.bo (2 usuarios) ya está activo.» Controles, todos con falla cerrada:

- **Aprobación.** Antes de crear el mensaje (y otra vez en la entrega) el código lee la plantilla desde WhatsApp
  Manager: `GET https://graph.facebook.com/<WHATSAPP_GRAPH_VERSION>/<WHATSAPP_WABA_ID>/message_templates?name=<name>&fields=name,status,category,language`
  (el mismo token). Solo se envía si coinciden exactamente el nombre y el idioma con `status=APPROVED` y
  `category=UTILITY`. Las respuestas se guardan en caché 10 minutos por proceso; los errores no se guardan y
  equivalen a "no aprobada" (se registra el código de motivo: `template_not_configured`, `template_not_found`,
  `template_not_approved`, `template_category_not_utility`, `template_status_unavailable`). Variable sin
  definir → ninguna llamada a Graph.
- **Política de envío.** `license_active` es una plantilla del sistema: `never` salvo que el pedido esté
  `active`; `auto` en un hilo iniciado por el cliente o con consentimiento transaccional; si no, un borrador
  para el directorio, como con toda plantilla.
- **Destinatario.** El celular de contacto que el cliente confirmó para el pedido (`set_contact_details`) si lo
  hay; si no, el número de WhatsApp del lead; un lead sin ninguno de los dos recibe solo el correo.
- **Como máximo una vez.** El worker de avisos de pedido marca el paso de WhatsApp antes de enviar; una caída a
  mitad del envío nunca se repite. Una falla de Graph no se reintenta (outbox `failed`, como con todo mensaje).

Los valores de los parámetros son texto en español para el cliente, nunca vacíos, y el cuerpo renderizado
reutiliza las mismas cadenas (solo cambia el texto mostrado; las fechas guardadas siguen en ISO /
`timestamptz`):

- **Fechas** (`válida hasta`, `vence el`) en America/La_Paz (UTC−4, sin horario de verano), sin segundos:
  `7 dic 2026, 23:52 (hora de Bolivia)` (`formatBoliviaDateTime`, `src/domain/time.ts`).
- **Estado del pedido** es una etiqueta en español, nunca el estado interno: `pendiente de pago`, `pagado`,
  `en activación`, … (`ORDER_STATE_LABELS_ES`, `src/domain/customer-copy.ts`); un valor inesperado se muestra
  como `en proceso`.
- **Políticas** son `«title» v«version»` unidas con `, `. El título viene del documento activo de la KB; si la
  KB no tiene ninguno, de `POLICY_NAMES_ES` (p. ej. `Términos v2`); si no, el genérico `Condiciones v«version»`.
  El doc_id nunca se muestra.
- **`charge_qr_link`**: una referencia del proveedor ausente o vacía se envía como `sin referencia`; un
  vencimiento ausente, como `la fecha indicada en el QR` (no se inventa ninguna fecha).

La llamada a la Graph API es
`POST https://graph.facebook.com/<WHATSAPP_GRAPH_VERSION>/<WHATSAPP_PHONE_NUMBER_ID>/messages` con
`Authorization: Bearer <WHATSAPP_ACCESS_TOKEN>` y un tiempo de espera. Los fallos no se reintentan
automáticamente. El mensaje de la bandeja de salida pasa a `failed` y el registro de entrega conserva el código
de error de Meta.

## 5. Estados de entrega

Los webhooks de estado (`sent`, `delivered`, `read`, `failed`) actualizan el registro saliente en
`whatsapp_messages`: último estado (monótono; `failed` es terminal), código/título de error de Meta, categoría
de precio e indicador de facturable. Un estado `failed` abre una tarea `channel_alert` en el directorio. Los
estados de ids de mensaje desconocidos se ignoran.

## 6. Contador mensual de mensajes de servicio

Cada mensaje de formato libre aceptado por la Graph API incrementa `whatsapp_usage_monthly.service_sent` para
el mes calendario actual **en UTC** (Meta informa el uso en UTC; para America/La_Paz esto desplaza el límite
cuatro horas). Las plantillas se cuentan por separado. Cuando el conteo alcanza
`WHATSAPP_FREE_SERVICE_WARN_AT` (y otra vez en `WHATSAPP_FREE_SERVICE_MONTHLY`), el servidor registra un aviso
y abre una tarea `channel_alert` en el directorio, una vez por mes. La tarea es visible en
`pnpm board list-tasks` y para el supervisor de finanzas mediante `list_board_tasks`. Cifras actuales:

```bash
pnpm board whatsapp-usage            # this month
pnpm board whatsapp-usage 2026-12
```

## 7. Herramientas MCP (rol `attention`, denegadas por defecto para cualquier otro rol)

| Herramienta                  | Propósito                                                                                                                  |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `list_pending_conversations` | elementos de trabajo de WhatsApp abiertos, los más antiguos primero, con el estado de la ventana (sin números de teléfono) |
| `read_conversation`          | mensajes de un hilo (el texto del cliente es dato), estado de entrega, estado de la ventana                                |
| `send_message`               | herramienta existente: responder en el hilo (política de envío → enviado, borrador o bloqueado)                            |
| `mark_conversation_handled`  | cerrar el elemento de trabajo después de responder o escalar                                                               |
| `create_handoff_link`        | enlace de un solo uso que traslada la conversación al agente web (también `sales`, `support`)                              |

El agente web (rol `web_attention`) no tiene ninguna de las herramientas de la cola de trabajo; ve una
conversación de WhatsApp solo mediante un token de traspaso válido (`resume_handoff`).

Verificación de contacto (regla del dueño, 14 dic 2026): el número de WhatsApp de la conversación se acepta tal cual
(`use_whatsapp_number=true`, sin código); todo correo se verifica con un código de 6 dígitos enviado a ese correo
(`send_contact_code` → `verify_contact_code`), y cualquier otro celular que escriba el cliente, con un código enviado
por la plantilla AUTHENTICATION `WHATSAPP_CONTACT_CODE_TEMPLATE` (categoría AUTHENTICATION, botón para copiar el
código, aprobada en WhatsApp Manager; se comprueba APPROVED antes de cada envío). Mientras no esté configurada o
aprobada, un celular escrito responde `phone_verification_unavailable` y la compra sigue con el número de WhatsApp y el
correo verificado.

### Traspaso a la web (ahorrar mensajes de WhatsApp, ofrecer voz)

WhatsApp es el canal de soporte; el panel web (chat + voz) es el principal. Traspasa la conversación cuando se
trate de una cotización o una compra, de un caso de soporte largo, o cuando el cliente envíe **notas de voz** o
quiera hablar (las notas de voz no se leen en WhatsApp):

1. `create_handoff_link { thread_id, reason }` con `reason` ∈ `quote`, `purchase`, `long_support`,
   `voice_note`, `other`. Devuelve `{ handoff_id, url, expires_at }`.
2. Envía la `url` **una vez** con `send_message { kind: 'reply', lead_id, thread_id, body }` en el mismo hilo
   (dentro de la ventana de 24 h), sin cambios, p. ej. "Sigamos por la web, ahí también puedes hablarnos por
   voz: <url>". No pongas la url en notas, escalamientos ni otras herramientas.
3. El enlace es válido 24 h (`HANDOFF_TTL_HOURS`) y funciona una vez. Un enlace nuevo revoca el anterior no
   usado; como máximo 5 por conversación en 24 h (`rate_limited` después). Si el cliente lo perdió, emite uno
   nuevo.

Cuando el cliente lo abre, el agente web lo canjea con `resume_handoff` y continúa con los últimos mensajes
(redactados), los casos abiertos y los ids de pedidos. Regla de las notas de voz: después del aviso fijo "solo
leemos texto", ofrece el enlace de traspaso con `reason: voice_note` en lugar de pedirle al cliente que escriba
todo.

## 8. Privacidad y seguridad

- El id/teléfono de WhatsApp se guarda solo como identificador de contacto del lead (dato personal, nunca en
  logs, nunca devuelto por las herramientas MCP). El nombre de perfil no se guarda. Los ids de mensaje
  (`wamid`) no se registran en logs porque codifican el número.
- `pnpm board erase-subject` y la purga por retención también eliminan los `whatsapp_messages`, los
  `channel_work_items` del titular y cualquier `whatsapp_events` aún no procesado que mencione su id de
  WhatsApp; `export-subject` los incluye. El borrado de un cliente cuyas suscripciones no estén todas
  canceladas se aplaza (un caso para un humano, sin borrar nada) hasta que el servicio se cancele en el
  proveedor mayorista.
- La verificación de la firma usa comparación en tiempo constante; el token de verificación también se compara
  en tiempo constante. Configuración faltante → el arranque falla (habilitado) o la ruta no existe
  (deshabilitado).
- Consulta [threat-model.es.md](threat-model.es.md) §15 y [../PRIVACY.es.md](../PRIVACY.es.md).

## 9. Limitaciones conocidas / TODO

- Sin descarga ni transcripción de medios (las notas de voz reciben la respuesta fija y, por parte del agente,
  un enlace de traspaso al agente de voz web).
- Todavía no hay una plantilla de seguimiento de casos para respuestas humanas después de 24 h; usa una
  plantilla de utilidad existente o escala.
- Solo la plantilla de licencia activa se verifica contra WhatsApp Manager antes de enviarla; las demás
  plantillas se envían tal como están configuradas (Meta rechaza una no aprobada y el mensaje del outbox queda
  `failed`).
- Los ids de usuario con alcance de negocio de Meta (si un webhook omite `from`) todavía no se manejan; el
  parser descarta esos mensajes.
- Un solo número de teléfono del negocio por despliegue.
