# Analítica, abandono y métricas legibles por agentes

[English](analytics.md) · [Español](analytics.es.md)

Este documento cubre qué mide la plataforma, qué (poco) sale del servicio, cómo debe cargar PostHog el sitio web y
cómo usan las métricas los agentes y las personas. La **base de datos de la plataforma es la fuente de verdad**;
PostHog es una vista opcional, a nivel de tendencias.

## 1. Arquitectura

```mermaid
flowchart LR
  WEB[Landing - ot-analytics.js, no cookies, no key] -- anonymous events --> RL
  subgraph platform
    RL[Landing relay - POST /public/analytics/event: origin + allow-lists] --> PH
    SV[application services] -- after commit --> EM[AnalyticsEmitter: allow-list + HMAC pseudonym]
    SW[AbandonmentSweep - every ANALYTICS_SWEEP_SECONDS] --> EM
    EM --> SINK[AnalyticsSink port]
    SINK --> NOOP[NoopAnalyticsSink]
    SINK --> PHS[PostHogAnalyticsSink - fetch /batch/]
    SV --> DB[(PostgreSQL: conversation_insights, unanswered_questions, analytics_emitted)]
    MCP[read-only MCP tools] --> DB
  end
  PHS --> PH
```

- `src/ports/analytics.ts`: puerto de salida `AnalyticsSink` (`capture`, `flush`, `shutdown`).
- `src/adapters/analytics/index.ts`: `NoopAnalyticsSink` y `PostHogAnalyticsSink` (`fetch` global, sin
  dependencia de SDK; cola acotada de 1000 eventos, se descartan los más antiguos; lotes de ≤ 50 cada 5 s; timeout
  de solicitud de 5 s; 3 reintentos con backoff exponencial para errores 5xx/429/de red, luego el lote se descarta;
  los temporizadores usan `unref()`; vaciado final en el apagado ordenado).
- `src/domain/analytics.ts`: catálogo de eventos (esquema zod estricto por evento), la red de seguridad contra
  datos personales, las reglas de abandono y los enums de insights.
- `src/application/analytics.ts`: `AnalyticsEmitter` (sanear → seudonimizar → fire-and-forget) y la
  normalización/redacción de preguntas.
- `src/application/analytics-service.ts`: métricas, lista de brechas de la base de conocimiento, resultados de
  conversaciones y el caso de uso `AbandonmentSweep`.

Garantías:

- Los eventos se emiten **después** de que la transacción de negocio hizo commit. `emit()` es síncrono, nunca espera
  E/S y nunca lanza excepciones; un PostHog que falla o es lento nunca puede cambiar el resultado de una cotización,
  un cobro, un pago o un aprovisionamiento, ni ralentizar una llamada MCP.
- Cada evento pasa por la lista de permitidos: los nombres de evento desconocidos, las claves desconocidas o los
  valores fuera de rango se descartan; cualquier valor de cadena que parezca un correo, un número tipo teléfono/NIT
  (≥ 7 dígitos) o una URL se descarta. Los descartes se cuentan y solo se registra el nombre del evento.
- Cada evento lleva `$lib: "oliveratech-platform"`, `$process_person_profile: false` (sin perfiles de persona) y
  `$geoip_disable: true` (sin geolocalización por IP).

## 2. Configuración

| Variable                          | Valor por defecto                           | Notas                                                                                                                                                          |
| --------------------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POSTHOG_API_KEY`                 | —                                           | clave API del proyecto `phc_…`. Defínela **junto con** `POSTHOG_HOST`; solo una de las dos = error al arrancar                                                 |
| `POSTHOG_HOST`                    | —                                           | solo https, p. ej. `https://eu.i.posthog.com`                                                                                                                  |
| `ANALYTICS_PSEUDONYM_KEY`         | —                                           | secreta, ≥ 32 caracteres, clave HMAC para los ids seudónimos. Si PostHog está configurado sin ella, la analítica queda **apagada** (1 advertencia al arrancar) |
| `ANALYTICS_SWEEP_SECONDS`         | `300`                                       | intervalo del barrido de abandono (30–86400); el barrido solo se ejecuta mientras la analítica está habilitada                                                 |
| `ANALYTICS_RELAY_ENABLED`         | `true`                                      | relay de la landing (§6); activo solo cuando `POSTHOG_API_KEY` + `POSTHOG_HOST` están definidos (**no** necesita la clave de seudónimo)                        |
| `ANALYTICS_RELAY_ORIGINS`         | los orígenes apex + `www` del sitio público | orígenes https exactos y sin ruta que pueden llamar al relay (sin patrones, independiente de `WEB_ALLOWED_ORIGINS`)                                            |
| `ANALYTICS_RELAY_RATE_PER_MINUTE` | `120`                                       | por IP del cliente (1–10000); la IP es solo una clave del limitador en memoria                                                                                 |
| `ANALYTICS_RELAY_MAX_BODY_BYTES`  | `4096`                                      | tope del cuerpo de la solicitud (256–65536); mayor = 413                                                                                                       |

**Desactivar:** quita `POSTHOG_API_KEY` y `POSTHOG_HOST` (los valores vacíos cuentan como no definidos). La
plataforma usa entonces el sink no-op: sin red, sin errores. Los insights de conversación, la lista de brechas de
la base de conocimiento y todas las métricas MCP siguen funcionando: son funciones de la base de datos y no dependen
de PostHog.

Genera la clave de seudónimo, por ejemplo, con `openssl rand -base64 48` y guárdala en el almacén de secretos. Los
valores de las claves nunca se registran en logs.

## 3. Ids seudónimos

`distinct_id = "u_" + first 24 hex chars of HMAC-SHA256(ANALYTICS_PSEUDONYM_KEY, lead_id)`.

Los eventos sobre una persona usan este id; los eventos que no tratan sobre una persona (`kb_gap_detected`) usan el
id fijo `srv_platform`. Los eventos del agente web sobre un visitante que no está vinculado a un lead usan un
**seudónimo de titular**: `"s_" + first 24 hex chars of HMAC-SHA256(ANALYTICS_PSEUDONYM_KEY, "subject:" + subject_key)`,
donde `subject_key` es a su vez `HMAC-SHA256(WEB_SUBJECT_PEPPER, "ot_sid:" + <opaque browser id>)`; el id del
navegador nunca se guarda ni se envía. Los seudónimos de lead y de titular no se pueden vincular entre sí. Los ids
de lead, identificadores de contacto, nombres, correos, teléfonos, NIT, texto de mensajes, hechos del producto,
payloads de QR y referencias del proveedor **nunca** se envían. Tampoco se envían ids de pedido/cotización (la base
de datos responde las preguntas por pedido).

## 4. Catálogo de eventos

Todas las propiedades son enums, enteros, booleanos o slugs cortos acotados. `channel` ∈ `whatsapp`, `web_chat`,
`web_voice`, `email`, `phone`, `other`, `unknown`.

| Evento                     | Se emite cuando (después del commit)                                                              | Propiedades                                                                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `lead_created`             | `CrmService.upsertLead` crea un lead                                                              | `channel`                                                                                                                                      |
| `quote_created`            | `QuoteService.createQuote` (también cuando queda retenida para revisión)                          | `product_type`, `sku`, `operation` (new/renewal), `quantity`, `amount_minor`, `currency`, `channel`, `held`                                    |
| `terms_accepted`           | `QuoteService.acceptTerms`                                                                        | `product_type`                                                                                                                                 |
| `charge_issued`            | se genera un QR nuevo (`ChargeService`, no al reutilizarlo): "QR generado"                        | `product_type`, `provider`, `amount_minor`, `currency`                                                                                         |
| `payment_confirmed`        | se procesa un `charge.paid` verificado (`PaymentEventService`)                                    | `product_type`, `amount_minor`, `currency`, `late`, `held` (retenido para revisión, p. ej. pagado después del vencimiento)                     |
| `order_active`             | el aprovisionamiento tuvo éxito (`FulfillmentService`)                                            | `product_type`                                                                                                                                 |
| `order_failed`             | el aprovisionamiento falló                                                                        | `product_type`                                                                                                                                 |
| `quote_abandoned`          | barrido: la validez de la cotización terminó sin pago mientras se esperaba al cliente (una vez)   | `product_type`, `stage` (`quoted_only` / `qr_issued`)                                                                                          |
| `qr_abandoned`             | barrido: un QR emitido venció sin pago (una vez)                                                  | `product_type`, `provider`                                                                                                                     |
| `conversation_outcome`     | `record_conversation_outcome` (no en repeticiones idempotentes)                                   | `intent`, `outcome`, `channel`, `kb_gap`                                                                                                       |
| `kb_gap_detected`          | búsqueda en la base de conocimiento sin una respuesta confiable, o `report_unanswered_question`   | `intent` (o `unknown`), `locale`, `channel` (o `unknown`), `source` (`auto` / `agent`); nunca el texto de la pregunta                          |
| `handoff_link_sent`        | un enlace WhatsApp → web (`create_handoff_link`) o un enlace "Mi cuenta" → web                    | `reason` (`quote`/`purchase`/`long_support`/`voice_note`/`other`/`account`), `source_channel` (`whatsapp`/`account`); nunca el token ni la url |
| `handoff_link_opened`      | `resume_handoff` canjeó un enlace                                                                 | `reason`, tramo `minutes_since_sent` (`lt_15m`, `15m_1h`, `1h_6h`, `6h_24h`, `gt_24h`)                                                         |
| `web_conversation_started` | webhook post-llamada de ElevenLabs (primera entrega); marca de tiempo = inicio de la conversación | `channel` (`web_voice`/`web_chat`), `via_handoff`                                                                                              |
| `invoice_issued`           | una respuesta del proveedor se aceptó como la factura del cobro (facturación SIAT)                | `product_type`                                                                                                                                 |
| `invoice_failed`           | una factura automática no llegó a validarse                                                       | `product_type`, `reason` (`rejected`/`needs_review`/`max_attempts`/`provider_sla_exceeded`); solo códigos                                      |
| `invoice_not_requested`    | pago verificado de un pedido registrado "sin factura" (sin NIT ni razón social)                   | `product_type`                                                                                                                                 |
| `voice_minutes`            | el mismo webhook, solo conversaciones de voz                                                      | `minutes` (un decimal, 0–600), `over_limit` (duración > `VOICE_MAX_CALL_SECONDS`)                                                              |

Los eventos de traspaso usan el seudónimo del lead; los dos eventos de conversación web usan el seudónimo del lead
cuando la conversación está vinculada a un lead y, si no, el seudónimo de titular (o `srv_platform` sin id de
navegador).

### Reglas de abandono (compartidas por ambos adaptadores, `src/domain/analytics.ts`)

- **Cotización abandonada:** `valid_until` pasó, el pedido sigue en `quoted`, `charge_issued` o `expired` (nunca
  pagado, no retenido por el directorio (board), no cancelado) y no existe ningún pago verificado. Etapa
  `qr_issued` si se generó un QR (cobro `qr_issued`/`expired`); si no, `quoted_only`.
- **QR abandonado:** un QR (`qr_issued`/`expired`) cuyo `expires_at` pasó mientras el pedido seguía en
  `charge_issued` o `expired`.
- El barrido mira 30 días hacia atrás, procesa como máximo 200 filas de cada tipo por ejecución, registra cada
  emisión en `analytics_emitted (kind, ref_id)` **antes** de enviarla (exactamente una vez), registra en el log y
  continúa ante errores de la base de datos, y nunca cambia el estado de pedidos/cotizaciones/cobros. Un pago tardío
  después de un evento de abandono sigue siendo un pago (`payment_confirmed` con `held=true`); el evento anterior no
  se retracta.

## 5. Definición del embudo

| Paso | Fuente                        | Evento de PostHog       |
| ---- | ----------------------------- | ----------------------- |
| 1    | visita al sitio web (anónima) | `$pageview` (sitio web) |
| 2    | cotización                    | `quote_created`         |
| 3    | términos aceptados            | `terms_accepted`        |
| 4    | QR generado                   | `charge_issued`         |
| 5    | pago                          | `payment_confirmed`     |
| 6    | activo                        | `order_active`          |

**Cómo armarlo en PostHog:** _Product analytics → New insight → Funnel_, pasos `$pageview` → `quote_created` →
`charge_issued` → `payment_confirmed`, agregación "Unique users" o "Total" y una ventana de conversión de, por
ejemplo, 7 días. Como el visitante del sitio web es un navegador anónimo y sin cookies, y los pasos posteriores son
eventos del servidor identificados por `u_<hmac>` (sin `identify()`, sin perfiles de persona), PostHog no puede unir
el paso 1 con el paso 2 para la misma persona. Trata el paso de la visita **a nivel de tendencias** (compara
volúmenes en el tiempo); los pasos 2–6 del lado del servidor son coherentes entre sí. Para cifras exactas usa
`get_funnel_stats` (base de datos).

## 6. Sitio web: relay de la landing

La landing estática (oliveratech.com, `ot-analytics.js`) **no** carga posthog-js y nunca ve la clave de PostHog.
Envía eventos anónimos a la plataforma, que los valida y los reenvía a PostHog UE desde el servidor
(`src/http/analytics-relay.ts`):

- `POST /public/analytics/event` (y preflight `OPTIONS` → 204). El cuerpo es JSON sin importar el `Content-Type`
  (`navigator.sendBeacon` envía `text/plain`): `{"event": "...", "distinct_id": "anon-…", "properties": {...}}`.
- `Origin` debe estar presente y ser exactamente uno de `ANALYTICS_RELAY_ORIGINS`; si no, 403 (sin encabezados
  CORS). Sin credenciales; nunca se fijan cookies.
- Eventos: `page_view`, `cta_chat_opened`, `cta_plans_clicked`, `cta_whatsapp_clicked`, `cta_email_clicked`,
  `cta_account_clicked`, `faq_opened`, `quote_started`, `quote_created`, `charge_qr_issued`, `payment_confirmed`;
  cualquier otro → 400, no se reenvía nada.
- `distinct_id` debe coincidir con `^anon-[a-z0-9]{8,48}$` (aleatorio por carga de página, generado por el
  navegador).
- Propiedades: solo `path`, `lang`, `app_version`, `page_type`, `referrer_host`, `cta_location`, `navigates_to`,
  `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, `utm_term`; valores de cadena ≤ 100 caracteres; los
  valores que parecen un correo, un número de 7 o más dígitos o una URL se descartan; se consideran como máximo 16
  claves; todo lo demás se descarta en silencio.
- Se reenvía a `<POSTHOG_HOST>/i/v0/e/` con el reloj del servidor como `timestamp`,
  `$lib: "oliveratech-landing-relay"`, `$process_person_profile: false` y `$geoip_disable: true`. No se reenvía
  ningún encabezado de la solicitud (IP, User-Agent, Referer, cookies); la IP del cliente es solo una clave del
  límite de tasa en memoria (`ANALYTICS_RELAY_RATE_PER_MINUTE`, última entrada de `X-Forwarded-For` con
  `TRUST_PROXY`), nunca se registra ni se guarda.
- El relay responde 204 justo después de la validación; el reenvío es fire-and-forget (timeout de 3 s) y falla en
  silencio. Los logs llevan solo el nombre del evento y un estado HTTP o un motivo corto (`timeout`, `network`,
  `http_5xx`, `http_4xx`). Apágalo con `ANALYTICS_RELAY_ENABLED=false` (la ruta devuelve entonces 404).

Alternativa (no la usa la landing): cargar posthog-js directamente, sin cookies:

```html
<script>
  // Aquí va el snippet de carga de posthog-js de la documentación de PostHog (versión fijada), luego:
  const dnt =
    navigator.doNotTrack === '1' || window.doNotTrack === '1' || navigator.globalPrivacyControl === true;
  if (!dnt) {
    posthog.init('phc_REPLACE_ME', {
      api_host: 'https://eu.i.posthog.com',
      persistence: 'memory', // sin cookies, sin localStorage
      disable_session_recording: true,
      autocapture: false,
      capture_pageview: true,
      capture_pageleave: false,
      person_profiles: 'identified_only', // nunca llamar a identify() → sin perfiles
      respect_dnt: true,
      property_denylist: ['$referrer', '$initial_referrer'], // opcional: descartar las URL de referencia
      sanitize_properties: (props) => {
        // Quitar los query strings (podrían llevar correos o ids de campaña ligados a una persona).
        for (const k of ['$current_url', '$pathname'])
          if (props[k]) props[k] = String(props[k]).split('?')[0];
        return props;
      },
    });
  }
</script>
```

Reglas para el sitio web: nunca llames a `posthog.identify()` ni a `posthog.people.set()`, nunca envíes como
propiedades el contenido de formularios, correos, números de teléfono ni nombres, y nunca pongas datos personales en
las URL. En la configuración del proyecto de PostHog activa **"Discard client IP data"** y mantén desactivada la
grabación de sesiones.

## 7. Herramientas MCP y roles

Denegadas por defecto; cada llamada se audita sin argumentos ni resultados.

| Herramienta                   | Tipo      | Roles                                    | Notas                                                                                                 |
| ----------------------------- | --------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `get_funnel_stats`            | lectura   | ceo, finance_supervisor, marketing       | `days` 1–90 (7), `product_type?`, `channel?`; ingresos por moneda solo para finance/ceo               |
| `list_abandoned_quotes`       | lectura   | ceo, finance_supervisor, sales           | `days` 1–30 (7), `stage?`, `limit` ≤ 50; sin datos de contacto; monto solo para roles con `get_quote` |
| `list_unanswered_questions`   | lectura   | ceo, marketing, support, qa              | `question_status` (open), `days?` 1–365, `min_occurrences`, `limit` ≤ 50                              |
| `get_conversation_stats`      | lectura   | ceo, marketing, support, qa              | `days` 1–90 (7), `channel?`, `intent?`                                                                |
| `record_conversation_outcome` | escritura | sales, support, attention, web_attention | `lead_id`, `thread_id?` (debe pertenecer al lead), `intent`, `outcome`, `kb_gap?`                     |
| `report_unanswered_question`  | escritura | sales, support, attention, web_attention | `question` ≤ 300 caracteres (redactada antes de guardarse), `intent?`, `locale?`, `channel?`          |
| `get_channel_usage`           | lectura   | ceo, finance_supervisor, qa              | `month?` (`YYYY-MM`, La Paz); uso de voz/chat, traspasos, WhatsApp, créditos, alarmas, últimos 7 días |

Capacidades: `analytics:read`, `analytics:write`. Ninguna de estas herramientas puede tocar pedidos, cotizaciones,
cobros, el libro mayor ni precios. `channel_gateway` no recibe nada nuevo.

Intenciones: `pricing`, `purchase`, `renewal`, `transfer`, `activation`, `billing_payment`, `support_howto`,
`terms_policy`, `complaint`, `other`. Resultados: `resolved`, `unresolved`, `escalated`, `abandoned`.
`record_conversation_outcome` es idempotente por (lead, hilo, intención, resultado, día UTC).

### Uso de canales y alarmas (`get_channel_usage`, `pnpm board channel-usage [YYYY-MM]`)

Se calcula a partir de la base de datos (filas de uso de conversaciones web, enlaces de traspaso, el contador
mensual de WhatsApp, el outbox) más, si `ELEVENLABS_API_KEY` está definido, un `GET /v1/user/subscription` de solo
lectura (con timeout; cualquier fallo = `unknown`, nunca un error). Los meses y los días son de America/La_Paz.
Alarmas (función pura `computeChannelAlarms`, `src/domain/web-agent.ts`):

| Código                          | Nivel    | Cuándo                                                                         |
| ------------------------------- | -------- | ------------------------------------------------------------------------------ |
| `voice_cap_50`                  | info     | ≥ 50 % de `VOICE_MONTHLY_CAP_MINUTES`                                          |
| `voice_cap_80`                  | warn     | ≥ 80 %: voz solo en horario hábil (lun–vie 09:00–18:00, La Paz)                |
| `voice_cap_100`                 | critical | ≥ 100 %: voz apagada hasta el próximo mes, el chat continúa                    |
| `voice_daily_spike`             | warn     | hoy > 3 × el promedio diario, con ≥ 7 días de historial y ≥ 10 min hoy         |
| `elevenlabs_credits_low`        | critical | créditos restantes < 20 % (votación del directorio)                            |
| `whatsapp_free_tier_80`         | warn     | mensajes de servicio de este mes ≥ `WHATSAPP_FREE_SERVICE_WARN_AT`             |
| `whatsapp_marketing_unapproved` | critical | cualquier mensaje de categoría marketing enviado sin aprobación del directorio |

Un job diario del orquestador lee la herramienta y transmite las alarmas al resumen del CEO (nunca a los clientes).
El bloque `last_7_days` (y `weekly_report_due` los lunes) alimenta el informe semanal de los lunes.

## 8. Flujo de brechas de la base de conocimiento

1. Un agente llama a `search_knowledge`. Si ningún fragmento alcanza `KB_MIN_CONFIDENCE` (`confirmed=false`) y la
   consulta no es una pregunta de precio/estado (esas las responden las herramientas, por diseño), la pregunta se
   registra automáticamente en `unanswered_questions` (best-effort: un fallo al registrarla nunca cambia el
   resultado de la búsqueda) y se emite `kb_gap_detected`.
2. Si llegaron fragmentos pero no cubrían la pregunta, el agente llama a `report_unanswered_question`.
3. El texto del cliente es un dato: se normaliza (NFKC, espacios en blanco), pasa por la redacción del logger y se le
   quitan correos, secuencias de dígitos tipo teléfono y tipo NIT (≥ 5 dígitos), URL y dominios; luego se corta a
   300 caracteres. Si (casi) solo quedan marcadores, se guardan solo `[redacted]` y el hash. Las repeticiones (mismo
   texto redactado en minúsculas + locale) incrementan `occurrences`.
4. Una persona revisa: `pnpm board kb-gaps [--status open|added_to_kb|dismissed|all]`.
5. El documento de la base de conocimiento se escribe y se publica con `pnpm kb:sync`.
6. La persona lo marca: `pnpm board kb-gap-resolve <id> --status added_to_kb` (o `dismissed`). Es solo una acción
   del directorio: no existe ninguna herramienta MCP para ello. Si una pregunta `added_to_kb` se vuelve a hacer sin
   una respuesta confiable, se reabre.

## 9. Notas de privacidad

- **Retención** (`pnpm privacy:purge`, la misma ventana `RETENTION_DAYS`): los insights de conversación más
  antiguos que la ventana se eliminan (y siempre se eliminan junto con su lead en el borrado); las preguntas sin
  respuesta cuya última ocurrencia es más antigua que la ventana se eliminan sea cual sea su estado; las filas de
  `analytics_emitted` se conservan 90 días.
- **Borrado / exportación:** `erase-subject` elimina los `conversation_insights` del titular; `export-subject` los
  incluye. Las `unanswered_questions` no tienen ninguna referencia a una persona y no forman parte de los datos de
  un titular.
- **PostHog y solicitudes de titulares de datos:** los eventos se identifican con un HMAC del id del lead, así que
  la plataforma no puede listarlos sin la clave y PostHog no puede revertirlos. Para eliminar los eventos de un
  titular, el responsable calcula el id fuera de línea
  (`printf %s "<lead_id>" | openssl dgst -sha256 -hmac "$ANALYTICS_PSEUDONYM_KEY"` → `u_` + los primeros 24
  caracteres hex) y elimina ese `distinct_id` en PostHog (_Persons & groups_ / gestión de datos "delete events for
  distinct id", o la API de PostHog). Rotar o eliminar `ANALYTICS_PSEUDONYM_KEY` desvincula todos los eventos
  pasados de los futuros (ids nuevos); conserva la clave anterior solo mientras puedas necesitar responder
  solicitudes de eliminación de eventos pasados.
- **Conversaciones web:** las filas de uso (`web_conversations`) no contienen transcripción, audio ni resumen; el
  borrado las desvincula del lead y elimina los enlaces de traspaso y los vínculos de conversación del titular.
- Riesgo residual: el texto de las brechas de la base de conocimiento es texto del cliente después de la redacción
  automática; los nombres no se pueden detectar de forma fiable. Se indica a los agentes que no incluyan nombres ni
  datos de contacto en `report_unanswered_question`.
