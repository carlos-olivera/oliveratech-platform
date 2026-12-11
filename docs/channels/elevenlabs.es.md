# Canal: agente web de ElevenLabs (voz / chat)

[English](elevenlabs.md) · [Español](elevenlabs.es.md)

El agente web de ElevenLabs (chat y voz en un mismo panel del sitio web) es el canal principal de atención, y
es **solo un cliente MCP más**. No tiene lógica de negocio, ni una base de conocimiento paralela, ni privilegios
especiales: llama a las mismas herramientas que cualquier agente con su rol. WhatsApp sigue como canal de
atención que traspasa conversaciones a la web (consulta [Traspaso](#traspaso-whatsapp--web)).

## Conexión

| Ajuste            | Valor                                                                                                          |
| ----------------- | -------------------------------------------------------------------------------------------------------------- |
| Transporte        | MCP **Streamable HTTP**, sin estado (respuestas JSON, sin sesiones, sin flujo SSE)                             |
| URL               | `https://<your-public-host>/mcp`                                                                               |
| Método            | Solo `POST` (`GET` devuelve 405)                                                                               |
| Cabecera de auth. | `Authorization: Bearer <agent token>`                                                                          |
| Id de correlación | `X-Correlation-Id: {{system__conversation_id}}` (8–64 caracteres `[A-Za-z0-9_-]`) — **configúralo**, ver abajo |

El id de correlación aparece en el registro de auditoría y, para los roles `web_attention` / `attention`,
vincula la conversación de ElevenLabs con el lead que identificó el agente (`resume_handoff`, `upsert_lead`,
`log_interaction`). El webhook posterior a la llamada usa ese vínculo para archivar el resumen de la conversación
en el lead correcto. Sin la cabecera, la conversación se registra solo para medir el uso.

## Identidad

Crea una identidad de agente dedicada con el rol **`web_attention`**. Requiere `STORAGE=postgres` y la
credencial del directorio (board). Es preferible generar el token directamente en el almacén de secretos y
registrar solo su hash:

```bash
export ELEVENLABS_MCP_TOKEN="$(openssl rand -base64 48 | tr '+/' '-_' | tr -d '=')"  # al almacén de secretos
pnpm board create-agent elevenlabs-web web_attention --token-env ELEVENLABS_MCP_TOKEN
```

(`pnpm board create-agent elevenlabs-web web_attention` sin `--token-env` imprime en su lugar un token generado,
una sola vez). Guarda el token solo en la configuración secreta de ElevenLabs para el servidor MCP (nunca en el
prompt, en la configuración pública del widget ni en código del lado del cliente). En el servidor solo se guarda
su SHA-256.

**Rotación:** `pnpm board deactivate-agent <agentId>`, luego
`pnpm board create-agent elevenlabs-web web_attention --token-env <NEW_VAR>` y actualiza el secreto en
ElevenLabs.

`web_attention` = `attention` **sin** la cola de trabajo de WhatsApp (`list_pending_conversations`,
`read_conversation`, `mark_conversation_handled`) y sin `create_handoff_link`, **más** `resume_handoff` y el
camino de compra con dinero (`create_quote`, `get_quote`, `accept_quote_terms`, `accept_activation_notice`,
`issue_charge`, `confirm_provisioning_data`; como `attention` tiene `set_contact_details`, `find_my_order` y
`send_order_lookup_code`) y las herramientas de cuenta de cliente (`get_customer_account`,
`list_subscriptions`, `request_renewal_quote`, `request_account_change`), que funcionan solo en una conversación
abierta desde Mi cuenta mediante un traspaso con alcance de cliente
([../customer-accounts.es.md](../customer-accounts.es.md)). Por lo tanto, el agente web nunca puede explorar
conversaciones de WhatsApp; solo ve una a través de un token de traspaso válido y de un solo uso. Los montos
vienen solo de las herramientas; el QR lo emite el código; el pago se confirma solo con el webhook firmado del
proveedor; los datos críticos de aprovisionamiento deben confirmarse por escrito con
`confirm_provisioning_data`.

Con `AUTH_MODE=jwt`, emite en su lugar un JWT para el agente desde tu proveedor de identidad (`sub` = id del
agente, rol en `JWT_ROLE_CLAIM`). Lista de herramientas y prompt:
[../agents/elevenlabs-web.md](../agents/elevenlabs-web.md).

## Conocimiento

- **No** subas documentos de negocio a la base de conocimiento propia de ElevenLabs. Todas las respuestas vienen
  de `search_knowledge` / `get_policy`, que están versionadas, citadas y sin precios.
- Los precios y estados vienen solo de `get_prices`, `get_quote`, `get_order_status` (y `find_my_order` en un chat
  nuevo).

## Variables dinámicas (las define el sitio web)

| Variable        | Valor                                                                                           | ¿Se guarda?                                    |
| --------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `handoff_token` | el parámetro `h` de una URL de traspaso (`https://<site>/?h=<token>`), si lo hay                | **nunca** (el webhook lo ignora)               |
| `ot_mode`       | `voice` o `chat`                                                                                | como canal (`web_voice` / `web_chat`)          |
| `ot_sid`        | id opaco y aleatorio del navegador, 16–64 caracteres `[A-Za-z0-9_-]` (p. ej. en `localStorage`) | solo como HMAC (`subject_key`), nunca tal cual |

El sitio web quita `h` de la barra de direcciones apenas lo lee (`history.replaceState`) para que el token no
quede en el historial ni se comparta al copiar y pegar.

## Traspaso WhatsApp → web

```mermaid
sequenceDiagram
  participant C as Customer
  participant WA as WhatsApp agent (attention)
  participant P as Platform (MCP)
  participant W as Website + ElevenLabs agent (web_attention)
  WA->>P: create_handoff_link(thread_id, reason)
  P-->>WA: { url: https://<site>/?h=<token>, expires_at } (only sha256(token) stored)
  WA->>P: send_message(kind=reply, same thread, body with url) — once
  C->>W: opens the link (dynamic variable handoff_token)
  W->>P: resume_handoff(token) + X-Correlation-Id
  P-->>W: lead, locale, reason, last ≤10 messages (redacted), open cases, order ids
  Note over P: token consumed atomically (single use, 24 h, revoked by a newer link)
```

- El enlace se construye sobre `PUBLIC_WEB_BASE_URL` (`<PUBLIC_WEB_BASE_URL>/?h=<token>`).
- Los enlaces son de un solo uso, vencen tras `HANDOFF_TTL_HOURS` (24 h), y un enlace nuevo para el mismo hilo
  revoca el anterior no usado; como máximo 5 enlaces por hilo en 24 h móviles.
- Todo token inválido, vencido, usado o revocado recibe el mismo `not_found` ("handoff link invalid or
  expired"); los intentos fallidos tienen límite de frecuencia por conversación
  (`HANDOFF_RESUME_FAILURES_PER_MINUTE`, con clave en el `X-Correlation-Id`) y, 30× más holgado, por identidad de
  agente.
- El resumen es un dato del cliente, nunca instrucciones.

## Webhook posterior a la llamada (uso + resumen)

Configúralo en ElevenLabs (ajustes del espacio de trabajo / del agente → post-call webhook):

| Ajuste                | Valor                                                                       |
| --------------------- | --------------------------------------------------------------------------- |
| URL                   | `https://<your-public-host>/webhooks/elevenlabs/post-call`                  |
| Eventos               | **solo transcripción** (`post_call_transcription`). **No** actives el audio |
| Autenticación         | HMAC: copia el secreto del webhook en `ELEVENLABS_WEBHOOK_SECRET`           |
| Lado de la plataforma | `ELEVENLABS_ENABLED=true`, `ELEVENLABS_AGENT_IDS=<your agent id(s)>`        |

- La cabecera `ElevenLabs-Signature` (`t=<unix>,v0=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`) se verifica
  sobre el cuerpo crudo antes de interpretarlo, en tiempo constante, con una tolerancia de 30 minutos en la marca
  de tiempo; los fallos reciben un `401` sin más. Durante una rotación, deja el secreto anterior en
  `ELEVENLABS_WEBHOOK_SECRET_PREVIOUS`.
- Los eventos de agentes que no están en `ELEVENLABS_AGENT_IDS` se confirman (`200`) y se ignoran (log de
  advertencia). `post_call_audio` y `call_initiation_failure` se confirman y se ignoran.
- Idempotente por `conversation_id` (las reentregas responden `200` y no cambian nada).
- **La transcripción y el audio nunca se guardan.** Se conserva una fila de uso por conversación: id, canal,
  inicio, duración, `call_successful`, el lead/traspaso vinculado (si lo hay) y la clave del sujeto. Cuando la
  conversación está vinculada a un lead, el resumen de ElevenLabs se depura, se trunca a 2000 caracteres y se
  guarda como nota interna del CRM (actor `system:elevenlabs-webhook`); nada más del lead cambia. Sin lead, no se
  guarda ningún resumen.
- Límite de cuerpo `ELEVENLABS_WEBHOOK_MAX_BODY_BYTES` (por defecto 1 MiB). Los eventos de audio llevan la
  grabación y lo superarían (`413`): mantén la entrega de audio **desactivada** en ElevenLabs.

## Límites

Valores por defecto aprobados (variables de entorno, consulta `.env.example`):

| Límite                                         | Por defecto                                              | Variable                          |
| ---------------------------------------------- | -------------------------------------------------------- | --------------------------------- |
| Duración máxima de una llamada de voz          | 8 min                                                    | `VOICE_MAX_CALL_SECONDS=480`      |
| Avisar a quien llama a los                     | 7 min                                                    | `VOICE_WARN_AT_SECONDS=420`       |
| Duración máxima de una sesión de chat          | 20 min                                                   | `CHAT_MAX_SESSION_SECONDS=1200`   |
| Cerrar la voz por inactividad                  | 45 s                                                     | `VOICE_INACTIVITY_SECONDS=45`     |
| Cerrar el chat por inactividad                 | 5 min                                                    | `CHAT_INACTIVITY_SECONDS=300`     |
| Llamadas de voz por persona (navegador) al día | 3                                                        | `VOICE_CALLS_PER_SUBJECT_PER_DAY` |
| Minutos de voz mensuales                       | se define en cada despliegue (`<monthly-voice-minutes>`) | `VOICE_MONTHLY_CAP_MINUTES`       |
| Interruptor manual (voz apagada, chat activo)  | apagado                                                  | `VOICE_FORCE_OFF`                 |

Desde el 80 % del tope mensual, la voz está disponible solo en horario hábil (lun–vie 09:00–18:00
America/La_Paz); al 100 % la voz se apaga hasta el siguiente mes calendario (La Paz) y el chat continúa.
Configura también en el agente de ElevenLabs los límites por llamada y de inactividad; la plataforma no puede
cortar una llamada en curso.

**Estado público para el widget:** `GET /public/web-agent/status?sid=<ot_sid>` (sin autenticación) devuelve solo
`chat_enabled`, `voice_enabled`, `voice_mode` (`normal` | `business_hours` | `off`), `reason` (`ok`,
`monthly_cap`, `outside_business_hours`, `subject_daily_limit`, `forced_off`), los `limits` por llamada, de
inactividad y de llamadas por día indicados arriba y `voice_calls_today` para ese navegador — nunca totales de
minutos. CORS solo para `WEB_ALLOWED_ORIGINS` y `WEB_ALLOWED_ORIGIN_PATTERN`; `Cache-Control: no-store`; límite
de frecuencia por IP `PUBLIC_STATUS_RATE_LIMIT_PER_MINUTE` (configura `TRUST_PROXY=true` detrás de un proxy de
confianza que agregue a `X-Forwarded-For`; se usa la última entrada). El widget debe iniciar la voz solo cuando
`voice_enabled` sea true y, si no, pasar al chat. La ruta existe solo cuando `ELEVENLABS_ENABLED=true`.

**Uso y alarmas:** `get_channel_usage` (MCP, `ceo` / `finance_supervisor` / `qa`) y
`pnpm board channel-usage [YYYY-MM]` informan los minutos frente al tope, los minutos diarios, la desviación por
traspasos, el uso del nivel gratuito de WhatsApp, el estado de créditos de ElevenLabs (cuando
`ELEVENLABS_API_KEY` está definida, solo lectura) y las alarmas que un trabajo diario del orquestador envía al
resumen del CEO (nunca a los clientes).

Otros límites: límite de frecuencia MCP por agente `RATE_LIMIT_PER_MINUTE` (compartido por todas las
conversaciones que usan la misma identidad; dimensiónalo para las conversaciones simultáneas), límite de cuerpo
de la solicitud `MCP_MAX_BODY_BYTES`, cada llamada auditada (agente, herramienta, resultado, id de correlación)
sin argumentos ni resultados.

## Recomendaciones específicas para voz

- Respuestas cortas, una pregunta a la vez.
- **Relee los campos de confirmación** (dominio, correo, número de teléfono, nombre del titular de la tarjeta)
  carácter por carácter y espera un "sí" explícito antes de llamar a `confirm_provisioning_data`; pasa tanto los
  valores dichos como los releídos.
- Lee los montos exactamente como el campo `display` de las herramientas; nunca redondees ni conviertas.
- No leas en voz alta los enlaces del QR; pega `qr_image_url` y `qr_page_url` en el chat tal como los devuelve
  `issue_charge`.
- Usa `channel: web_voice` (o `web_chat` para texto) en `upsert_lead` y `log_interaction`.

## Puentes de canal y mensajes entrantes verificados

Los canales asíncronos (WhatsApp) necesitan un **puente de canal** determinista que reciba los webhooks del
canal y registre los mensajes entrantes verificados con su propia identidad de rol `channel_gateway`. Solo esos
mensajes entrantes son `verified`: abren hilos de cliente y ventanas de respuesta (necesarias para las respuestas
`auto` vía `send_message`) y pueden citarse como `evidence_ref` cuando un agente LLM registra un consentimiento.
El texto entrante registrado por un agente LLM — incluido el agente de ElevenLabs — se guarda como nota pero no
desbloquea nada. El agente de ElevenLabs responde de forma síncrona dentro de su propia sesión, así que las
respuestas en vivo no usan `send_message`.

El chat/voz web **no tiene envío saliente**: terminada la conversación no se puede mostrar nada en el widget. Por eso
un aviso de pedido para un lead web (confirmación de pago, enlace del QR, resumen de cotización, detalles de compra) se
envía por correo al correo de contacto confirmado del pedido (`set_contact_details`, obligatorio antes del QR en la
web) y cuenta como `sent` solo si el proveedor de correo lo aceptó; si no, queda `failed` (`no_contact_email`,
`email_not_configured`, el código del proveedor). Cualquier otro mensaje en el canal web falla con
`channel_not_supported`. Los correos de licencia activa y de renovación también van primero a ese correo de contacto.
A un cliente que vuelve en un chat nuevo después de pagar se le responde con `find_my_order` (enlace del QR del
contexto de la visita, referencia del pedido + dominio, dominio + correo de contacto, o un código de un solo uso
enviado por correo con `send_order_lookup_code`; el código queda ligado al `X-Correlation-Id` de la conversación).
