# Privacidad

[English](PRIVACY.md) · [Español](PRIVACY.es.md)

Este documento describe qué datos personales procesa `oliveratech-platform`, por qué, durante cuánto tiempo y
cómo se atienden los derechos de los titulares. Describe el comportamiento del software; **no es asesoramiento
legal**. Cada negocio que lo despliega es el responsable del tratamiento y debe adaptar su propio aviso de
privacidad y sus bases legales a su jurisdicción.

## Inventario de datos

| Datos                            | Dónde (tabla)                                                | Datos personales                                                                                                                                                                                                                                                                       | Finalidad                                                                                                                                                  |
| -------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Leads                            | `leads`                                                      | nombre visible opcional, canal y handle de contacto (p. ej., un número de mensajería), locale                                                                                                                                                                                          | identificar y responder al cliente                                                                                                                         |
| Consentimientos                  | `consents`                                                   | finalidad (`transactional`, `marketing`, `data_processing`), otorgado/denegado, fuente, referencia de evidencia                                                                                                                                                                        | registrar decisiones de consentimiento; prevalece la última decisión por finalidad                                                                         |
| Hilos e interacciones            | `threads`, `interactions`                                    | resúmenes de conversación escritos por agentes                                                                                                                                                                                                                                         | contexto para ventas/soporte                                                                                                                               |
| Seguimientos                     | `follow_ups`                                                 | texto del motivo                                                                                                                                                                                                                                                                       | programación                                                                                                                                               |
| Casos de soporte                 | `cases`                                                      | resumen y notas del caso                                                                                                                                                                                                                                                               | soporte, escalamientos                                                                                                                                     |
| Pedidos                          | `orders`                                                     | datos del producto (p. ej., dominio, número de teléfono para una recarga) y los datos de aprovisionamiento con doble confirmación (p. ej., correo del administrador, nombre del titular de la tarjeta)                                                                                 | cumplir la compra                                                                                                                                          |
| Cotizaciones y cobros            | `quotes`, `charges`                                          | ninguno (montos, ids, referencias del proveedor, datos del QR)                                                                                                                                                                                                                         | el flujo del dinero                                                                                                                                        |
| Outbox                           | `outbox`                                                     | cuerpos de los mensajes salientes                                                                                                                                                                                                                                                      | entrega y aprobación del directorio (board)                                                                                                                |
| Canal de WhatsApp                | `whatsapp_messages`, `channel_work_items`, `whatsapp_events` | ids, tipos y estados de entrega de los mensajes (sin contenido); elementos de la cola de trabajo; datos de webhooks verificados (id de WhatsApp y texto) guardados solo hasta procesarlos                                                                                              | entrega por el canal, cola de atención, procesamiento a prueba de caídas                                                                                   |
| Tareas del directorio            | `board_tasks`                                                | ids y códigos de motivo; los motivos de escalamiento en texto libre pueden contener datos personales (se censuran al borrar)                                                                                                                                                           | revisión humana                                                                                                                                            |
| Eventos de pago                  | `payment_events`                                             | proyección mínima; los datos enmascarados del pagador se descartan, solo se guarda un id de transacción opcional del proveedor                                                                                                                                                         | confirmación del pago                                                                                                                                      |
| Registro de auditoría            | `audit_log`                                                  | ninguno: id del agente, rol, herramienta, resultado, id de correlación, duración (sin argumentos ni resultados)                                                                                                                                                                        | rendición de cuentas                                                                                                                                       |
| Libro mayor                      | `ledger_entries`                                             | ninguno: montos, moneda, referencias del proveedor, ids de evento                                                                                                                                                                                                                      | contabilidad                                                                                                                                               |
| Agentes                          | `agents`                                                     | ninguno (nombres de agentes, hashes de tokens)                                                                                                                                                                                                                                         | autenticación                                                                                                                                              |
| Base de conocimiento             | `kb_documents`, `kb_chunks`                                  | ninguno esperado (políticas del negocio)                                                                                                                                                                                                                                               | respuestas con citas                                                                                                                                       |
| Insights de conversación         | `conversation_insights`                                      | vinculados a un lead: canal, locale, códigos de intención y resultado, marca de vacío en la KB — sin texto libre                                                                                                                                                                       | métricas de calidad del servicio                                                                                                                           |
| Preguntas sin respuesta          | `unanswered_questions`                                       | ninguno previsto: texto de la pregunta censurado (se eliminan correos, números con forma de teléfono/NIT y URLs), sin vínculo a lead/hilo; no se pueden excluir del todo los nombres                                                                                                   | lista de vacíos de la KB para mejorar la base de conocimiento                                                                                              |
| Registro de emisión de analítica | `analytics_emitted`                                          | ninguno (tipo de evento + id de cotización/cobro, marca de tiempo)                                                                                                                                                                                                                     | eventos de analítica del lado del servidor exactamente una vez                                                                                             |
| Enlaces de traspaso              | `handoff_links`                                              | vínculo de lead y de hilo de WhatsApp, código de motivo, marcas de tiempo; el token se guarda solo como hash sha256                                                                                                                                                                    | traspaso de WhatsApp → web (un solo uso)                                                                                                                   |
| Vínculos de conversación web     | `web_conversation_links`                                     | id de conversación del agente web → lead (y traspaso), primera vez visto                                                                                                                                                                                                               | archivar el resumen post-llamada en el lead correcto                                                                                                       |
| Conversaciones web               | `web_conversations`                                          | solo uso (id, canal, inicio, duración, éxito, vínculo al lead, clave de sujeto HMAC); sin transcripción, audio ni resumen                                                                                                                                                              | límites de voz, reportes de uso                                                                                                                            |
| Clientes                         | `customers`                                                  | razón social y NIT (datos empresariales; datos personales en el caso de unipersonales), dominio principal, lead de origen                                                                                                                                                              | contrato, facturación                                                                                                                                      |
| Contactos del cliente            | `customer_contacts`                                          | direcciones de correo y números de teléfono con rol, fecha de verificación y origen (`source = order_contact`: el contacto de la compra leído de vuelta y confirmado antes del QR)                                                                                                     | inicio de sesión, recordatorios, administración de la cuenta                                                                                               |
| Suscripciones                    | `subscriptions`, `customer_order_links`                      | dominio, plan, licencias, plazo y vencimiento (sin montos)                                                                                                                                                                                                                             | el servicio vendido, renovaciones                                                                                                                          |
| Facturas y recibos               | `invoices`                                                   | ids, número SIAT, CUF (manual), fecha, referencia opaca del documento, copia de la razón social y el NIT a los que se emitió el documento                                                                                                                                              | obligaciones tributarias, acceso del cliente a sus documentos                                                                                              |
| Identidades de facturación       | `billing_identities`                                         | por pedido: elección "sin factura", o tipo y número de documento (NIT/CI/…), complemento del CI, razón social, correo de facturación                                                                                                                                                   | emitir la factura tributaria SIAT (obligación legal)                                                                                                       |
| Contactos de la compra           | `order_contacts`                                             | por pedido: correo de contacto (uno que el cliente ya usa; nunca uno del dominio que compra) y celular opcional (E.164, escrito por el cliente o el número de WhatsApp que confirmó), fecha de confirmación                                                                            | avisar al cliente que se confirmó el pago y que la licencia está activa (correo y aviso de WhatsApp de licencia activa); segundo factor de `find_my_order` |
| Trabajos de facturación          | `invoice_jobs`                                               | ninguno directamente: ids, estado, referencia `OT-FAC`, Message-IDs, ids del servicio de correo, número de factura, referencias de documentos                                                                                                                                          | emisión, historial fiscal (también documentos anulados)                                                                                                    |
| Documentos fiscales              | `fiscal_documents`                                           | el PDF de la factura recibido del proveedor (número de documento y razón social del comprador), inmutable                                                                                                                                                                              | obligación legal de conservar y entregar documentos fiscales                                                                                               |
| Respuestas del proveedor         | `inbound_emails`, `email_webhook_events`                     | sin datos de clientes: ids del servicio, estado/motivo, trabajo asociado, sha256 del PDF, dirección del proveedor o un sha256, asunto; sin cuerpo                                                                                                                                      | asociar las facturas del proveedor, protección contra repeticiones                                                                                         |
| Códigos de inicio de sesión      | `auth_otp_challenges`                                        | solo HMAC del correo, del código y de la IP (con clave `AUTH_CODE_PEPPER`)                                                                                                                                                                                                             | inicio de sesión sin contraseña, límites de tasa                                                                                                           |
| Sesiones del portal              | `customer_sessions`                                          | ids de cliente/contacto, método, marcas de tiempo, sha256 del token de la cookie                                                                                                                                                                                                       | autenticación                                                                                                                                              |
| Recordatorios de renovación      | `renewal_reminders` (+ `outbox`)                             | suscripción, hito, canal, id de contacto; el cuerpo del mensaje vive en `outbox`                                                                                                                                                                                                       | avisos de renovación (aprobados por el directorio por defecto)                                                                                             |
| Avisos de pedido                 | `order_notices` (+ `outbox` para WhatsApp)                   | ninguno: id del pedido, estado, códigos de motivo por canal, marcas de tiempo; el cuerpo de WhatsApp (nombre, dominio) vive en `outbox`                                                                                                                                                | aviso de "licencia activa" exactamente una vez por pedido                                                                                                  |
| Compuerta de saldo del mayorista | tablas `rc_*` (ver docs/reseller-provider-balance.es.md)     | ninguno: ids de pedido, montos en la moneda de la cuenta del proveedor reseller, marcas de tiempo, códigos de motivo, ids de pedido del proveedor reseller; la auditoría de topes/tipo de cambio (`rc_admin_audit`) también guarda la etiqueta `requested_by` del operador y el motivo | comprar licencias al mayorista, conciliación                                                                                                               |

**Agente web (ElevenLabs).** El webhook post-llamada nunca guarda la transcripción ni el audio (habilita en
ElevenLabs solo el evento de transcripción, nunca el de audio). El resumen de la conversación producido por
ElevenLabs se guarda solo cuando la conversación está vinculada a un lead conocido, como nota interna del CRM
censurada (≤ 2000 caracteres); de lo contrario solo se conserva la fila de uso. El id de navegador que envía el
sitio web (`ot_sid`) nunca se guarda: solo su HMAC con `WEB_SUBJECT_PEPPER` (clave de sujeto), que se usa para
el límite diario de llamadas de voz. La variable dinámica `handoff_token` se ignora.

Logs: JSON estructurado con censura obligatoria de datos de contacto, nombres, cuerpos de mensajes, tokens y
secretos.

**Contactos de la compra (`order_contacts`).** Se piden antes del QR (`set_contact_details`), se leen de vuelta al
cliente y se registran solo después de que los confirma; las compras web requieren un correo (celular opcional), las de
WhatsApp confirman el número de WhatsApp y, mientras `OT_WA_REQUIRE_CONTACT_EMAIL=true` (por defecto), también piden
un correo de contacto. Se usan solo para los avisos de pago y activación (el chat web no tiene envío saliente, así que
la confirmación del pago de una compra web se envía a ese correo; el correo confirmado es el consentimiento
transaccional de ese aviso), los recordatorios de renovación (el correo de contacto es su destino principal; los
correos verificados de administración/facturación solo si no hay ninguno) y el correo de pago adicional; después del
pago verificado se copian a la cuenta del cliente marcados `source = order_contact` (si no estaban): **verificados**
cuando el pedido trae la prueba de un código de un solo uso (o es el propio número de WhatsApp del lead), no
verificados en pedidos registrados antes del 14 dic 2026. Los agentes
solo los ven enmascarados; nunca aparecen en logs, en la auditoría ni en analítica. `find_my_order` (un cliente que
pregunta por una compra desde un chat nuevo) usa el correo de contacto como segundo factor y devuelve solo un estado
general — sin correo, teléfono, nombre, NIT, monto, plan, ids ni enlaces de QR; un correo equivocado responde
exactamente igual que un dominio desconocido, y las consultas tienen límite por conversación y por dominio. También se
acepta la referencia visible del pedido (12 caracteres, en nuestros correos y en la descripción del pago «Pedido …»)
junto con el dominio.

**Códigos de verificación de contacto (`contact_verifications`).** Todo correo de una compra (y un celular escrito en
el chat web) se comprueba con un código de 6 dígitos antes de usarlo (`send_contact_code` → el cliente lo escribe →
`verify_contact_code`; regla del dueño, 14 dic 2026). Solo se guardan HMAC (con `AUTH_CODE_PEPPER`: de la dirección, del
código ligado a la fila y de la clave de la conversación) más el id del lead, el canal, las fechas (código válido 10
minutos, prueba 24 h) y el número de intentos — nunca la dirección, el código ni el id de la conversación. Las filas se
borran con `pnpm privacy:purge` cuando terminaron el código y la prueba (se guardan al menos 24 h por los límites por
dirección) y junto con el lead al borrarlo. El contacto del pedido guarda solo cuándo se verificó
(`order_contacts.email_verified_at` / `phone_verified_at`). Los códigos de celular se envían por una plantilla de
autenticación de WhatsApp solo si `WHATSAPP_CONTACT_CODE_TEMPLATE` está configurada.

**Códigos de consulta de un solo uso (`order_lookup_codes`).** Para un cliente en un chat nuevo que solo recuerda el
correo de contacto, `send_order_lookup_code` envía un código de 6 dígitos a esa dirección si un pedido reciente la tiene
como correo de contacto confirmado; la respuesta es siempre la misma (nunca revela si existe una compra). Solo se
guardan HMAC (del código, ligado a la fila; del id de la conversación) más el id del pedido, el vencimiento (10
minutos), el número de intentos (máximo 5) y la fecha de uso — nunca el código, el correo ni el id de la conversación;
los límites por correo usan su HMAC como clave. Las filas vencidas las borra `pnpm privacy:purge`; borrar un lead
borra los códigos de sus pedidos. Clave: `ORDER_LOOKUP_CODE_KEY` o, si no está, derivada de `AUTH_CODE_PEPPER`.

**Pagos adicionales.** Cuando llega un pago adicional real (otro pago de un pedido ya pagado, o el pago de un pedido
cancelado), se envía al cliente una sola vez un correo que avisa que se le devolverá dentro de 48 horas — primero al
correo de contacto de la compra, nunca al buzón del administrador de un dominio que todavía no está activo. El asiento
del libro mayor guarda solo referencias del proveedor y montos; el resumen del caso de devolución no lleva datos
personales.

## Bases legales (genéricas)

Correspondencia típica (que el responsable debe confirmar para su jurisdicción):

- **Contrato / medidas precontractuales:** lead, hilo, cotización, pedido, cobro, datos de aprovisionamiento.
- **Consentimiento:** mensajes de marketing (la política de envío bloquea el marketing sin consentimiento de
  marketing registrado); el contacto transaccional iniciado por el negocio fuera de un hilo del cliente
  requiere opt-in transaccional o aprobación del directorio.
- **Obligación legal:** registros del libro mayor y de facturación.
- **Interés legítimo:** seguridad, prevención de fraude, registro de auditoría, historial de soporte.

## Minimización

- Los agentes guardan solo lo necesario; `upsert_lead` acepta únicamente un handle y un nombre visible
  opcional.
- WhatsApp: solo se conservan el id de WhatsApp (como handle del lead) y el texto de los mensajes de texto; los
  nombres de perfil, pies de foto, archivos multimedia y ubicaciones no se guardan ni se descargan; los datos
  crudos del webhook se borran una vez procesados.
- `get_lead` no devuelve el handle de contacto a los agentes.
- Los datos del producto se validan con esquemas estrictos por producto (se rechazan campos desconocidos).
- Los metadatos enviados al proveedor con los cobros contienen solo ids de pedido y de cotización; la
  descripción del cobro es una etiqueta de pedido no personal.
- Los datos del pagador que envía el proveedor llegan enmascarados y no se guardan, salvo un id de transacción
  opcional del proveedor (`payerProviderTxId`) que se conserva en los campos de referencia del libro mayor.
- No se necesita identificación tributaria sin factura: el cliente puede dejar en blanco el NIT/CI y la razón
  social ("Si no nos das NIT y razón social, queda en blanco."). El pedido se registra entonces internamente "sin
  factura" (`invoice_requested = false`) sin número de documento, razón social ni correo de facturación, y no se
  envía nada al proveedor de facturación.
- La prueba de humo del directorio contra el proveedor de facturación (`invoice-smoke-test`) envía solo datos
  sintéticos (`PRUEBA`); la dirección de prueba propia del operador que guarda nunca la imprime el directorio.

## Conservación

- `RETENTION_DAYS` (por defecto 365, mínimo 30) controla la ventana de purga.
- `pnpm privacy:purge [--dry-run]` (prográmalo, p. ej., a diario) borra los leads cuya última actividad es
  anterior a la ventana, que no tienen consentimiento de marketing vigente ni pedidos abiertos (estados distintos
  de `active`, `cancelled`, `expired`, `failed`).
- Los asientos del libro mayor y los registros de pedidos/cobros se conservan sin PII por obligaciones
  contables.
- Facturación SIAT: `invoices`, `invoice_jobs`, `fiscal_documents` y la identidad de facturación de cada pedido
  (tipo de documento, número, complemento, razón social) se conservan durante el plazo de conservación
  tributario (se asume indefinido en la plataforma; a confirmar por el contador) porque forman parte del
  registro fiscal. **No** se borran con el titular; el correo de facturación de la identidad de facturación
  **sí** se elimina al borrar. La identidad de facturación se incluye en `export-subject`.
- Cuentas de cliente: los desafíos OTP se borran después de 24 h y las sesiones del portal 7 días después de
  vencer o de ser revocadas (mismo `pnpm privacy:purge`); un lead cuyo cliente tiene una suscripción que vence
  después del corte no se purga, y uno cuya suscripción aún no está cancelada se aplaza (caso de borrado para
  una persona, ver más abajo).
- Facturas y recibos: las filas (con su copia de razón social / NIT) y los PDF guardados se conservan **unos 5
  años desde la fecha de emisión** (`TAX_INVOICE_RETENTION_YEARS = 5`). Es un supuesto operativo **por
  confirmar con un abogado**, no un requisito legal citado. No forman parte de la purga de `RETENTION_DAYS` y
  nada los borra automáticamente; purgar la razón social / NIT de documentos antiguos es una tarea pendiente que
  espera esa confirmación.
- Los contactos de la compra (`order_contacts`) actualizados por última vez antes de la ventana se borran con la
  misma purga (la cuenta conserva sus propios contactos); se borran junto con el titular al borrarlo. Los códigos de
  consulta de un solo uso vencidos (`order_lookup_codes`) se borran con la misma purga, y con los pedidos del titular al
  borrarlo.
- La misma purga borra los `conversation_insights` registrados antes de la ventana (también se borran junto con
  su lead al borrar) y las `unanswered_questions` cuya última aparición es anterior a la ventana (sea cual sea
  su estado); las filas de `analytics_emitted` se conservan 90 días; también se borran las filas de uso de
  `web_conversations` iniciadas antes de la ventana.

## Derechos de los titulares

Los ejecuta el directorio mediante la CLI (se requiere la credencial del directorio):

| Derecho               | Comando                                                                                                                                      | Efecto                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Acceso / portabilidad | `pnpm board export-subject <leadId>`                                                                                                         | JSON con lead, consentimientos, hilos, interacciones, seguimientos, casos, pedidos, identidades de facturación, contactos de la compra (`order_contacts`), registros de mensajes de WhatsApp, elementos de trabajo, insights de conversación, enlaces de traspaso (sin el hash del token), filas de uso de conversaciones web y, para un cliente, la cuenta (cliente, contactos, suscripciones, filas de facturas/recibos, sesiones sin el hash del token, recordatorios de renovación)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Borrado               | solicitud desde Mi cuenta o el agente web (abre un caso), luego `pnpm board subscription-cancel <sub>` y `pnpm board erase-subject <leadId>` | una solicitud solo abre un caso para una persona (tarea del directorio con las referencias del pedido en el proveedor); una persona primero cancela el servicio en el proveedor reseller y lo registra con `subscription-cancel`; `erase-subject` no borra nada mientras alguna suscripción del cliente no esté cancelada (devuelve `deferred`, abre o reutiliza el caso de borrado). Después borra los insights de conversación, los enlaces de traspaso y los vínculos de conversación web, y desvincula del lead las filas de uso de conversaciones web; para un cliente: borra contactos, sesiones, desafíos de inicio de sesión, recordatorios de renovación y elementos del outbox dirigidos al cliente, quita el dominio de sus suscripciones (canceladas) y conserva una fila de cliente seudónima (sin razón social, NIT ni dominio) más las filas de facturas/recibos **con su copia de razón social / NIT** (registros tributarios, unos 5 años, por confirmar con un abogado); vacía el correo de facturación de sus identidades de facturación (el número de documento y la razón social se quedan: registro fiscal); borra interacciones, hilos, seguimientos, mensajes del outbox, casos, registros de mensajes de WhatsApp, elementos de trabajo y datos de webhooks de WhatsApp sin procesar que mencionen al titular; censura los motivos de escalamiento en las tareas del directorio (vinculadas al lead directamente o a través de sus pedidos); borra los contactos de la compra (`order_contacts`) y los códigos de consulta de un solo uso (`order_lookup_codes`) de sus pedidos; censura los datos del pedido y los valores de aprovisionamiento confirmados; borra los consentimientos; si el lead no tiene pedidos, se borra el lead; de lo contrario se conserva una fila de lead seudónima (sin nombre, sin handle, con `erased_at` definido — las purgas posteriores la omiten) para que las referencias de pedidos y del libro mayor sigan siendo válidas |

El libro mayor conserva solo referencias sin PII (ids, montos, referencias del proveedor). La rectificación la
hace el agente actualizando el lead (`upsert_lead`) o el directorio.

## Encargados y terceros

Según la configuración:

- **Proveedor de pagos (Kaia Pay):** crea cobros QR y envía eventos de pago/liquidación. Recibe el monto, la
  descripción, nuestro id de cotización como referencia externa y los ids de pedido/cotización como metadatos.
- **Proveedor de embeddings** (solo cuando `EMBEDDINGS_PROVIDER=openai-compatible`): recibe el texto de los
  documentos de la KB y las búsquedas escritas por los agentes. Con el proveedor `hashing` por defecto, nada sale
  del servicio.
- **Meta (WhatsApp Cloud API)** cuando `WHATSAPP_ENABLED=true`: transporta la conversación; recibe el id de
  WhatsApp del cliente y los mensajes salientes/parámetros de plantilla.
- **Proveedores de canal** (chat web, voz web de ElevenLabs): procesan la conversación en sí bajo sus propios
  términos; actúan como clientes MCP de este servicio. ElevenLabs además envía un evento post-llamada firmado
  (ver arriba qué se conserva). Con `ELEVENLABS_API_KEY` definido, la plataforma solo lee el uso de la
  suscripción de la cuenta (sin datos personales).
- **Analítica de producto (PostHog, host de la UE)** — solo cuando están configurados `POSTHOG_API_KEY`,
  `POSTHOG_HOST` y `ANALYTICS_PSEUDONYM_KEY`. Los eventos del lado del servidor llevan un id seudónimo
  (HMAC-SHA256 del id del lead con una clave secreta; el id del lead en sí nunca se envía) y solo propiedades no
  personales de una lista de permitidas (tipo de producto, SKU, cantidad, monto y moneda, canal, códigos de
  intención/resultado, marcas); sin perfiles de persona (`$process_person_profile: false`), sin GeoIP. El sitio
  web (repositorio aparte) envía eventos anónimos de una lista de permitidos (id aleatorio por carga de página,
  sin cookies) a un relay de la plataforma (activo con `POSTHOG_API_KEY` + `POSTHOG_HOST`, desactivado con
  `ANALYTICS_RELAY_ENABLED=false`) que los reenvía a PostHog sin la IP del visitante ni ninguna cabecera de la
  solicitud; la IP se usa solo para limitar la tasa en memoria y nunca se registra ni se guarda. Borrado en
  PostHog: elimina el `distinct_id` del titular (procedimiento en [docs/analytics.es.md](docs/analytics.es.md));
  rotar la clave del seudónimo desvincula los eventos pasados.
- **Resend (correo transaccional)** cuando `RESEND_API_KEY` está definido: recibe la dirección del destinatario
  y el mensaje (códigos de inicio de sesión; recordatorios de renovación aprobados; correos de factura con el PDF
  adjunto; solicitudes de factura al proveedor de facturación; alertas de finanzas y los avisos de activación al
  cliente descritos más abajo). Con `INVOICE_INBOUND_ENABLED=true` también recibe las respuestas del proveedor
  (Resend Inbound); la plataforma las obtiene, conserva solo metadatos (sin cuerpo) y el PDF aceptado.
- **Proveedor de facturación** (solo con `INVOICING_ENABLED=true` e `INVOICING_PROVIDER=email`; la prueba de humo
  del directorio le envía solo una solicitud sintética `PRUEBA` sin datos de clientes): recibe, **por correo**,
  por cada pedido pagado que solicita factura: la referencia `OT-FAC`, los códigos de producto, las cantidades y
  los montos, el tipo y número de documento del comprador (complemento del CI si lo hay), la razón social y el
  correo de facturación del cliente; emite la factura ante el SIN y responde con el PDF. Es encargado del
  tratamiento según el contrato del negocio; el correo entre el subdominio de envío de la plataforma y el
  proveedor viaja por el sistema de correo (TLS cuando ambos lados lo soportan). Conservación: las filas de
  `inbound_emails` que no se convirtieron en documento fiscal se borran a los 180 días, los ids de entrega del
  webhook a los 7 días; las filas aceptadas se quedan con el registro fiscal.
- **Google (inicio de sesión)** solo con `AUTH_GOOGLE_ENABLED=true`: el cliente se autentica en Google;
  recibimos un ID token y no conservamos nada de él salvo la sesión (el correo y `hd` solo se comparan, nunca se
  guardan).
- **Proveedor reseller** (solo con `OT_RC_ENABLED=true`): recibe el dominio, las licencias, el plazo y el plan del
  pedido para colocar el pedido de Workspace bajo nuestro id de cliente en el proveedor reseller; puede necesitar el correo del
  administrador durante la configuración en el proveedor reseller (fuera del alcance de este documento).
- **Alertas de finanzas** (solo cuando están configuradas): la dirección de correo de finanzas
  (`OT_FINANCE_ALERT_EMAIL`, vía Resend) y el webhook del agente de finanzas reciben el id del pedido, el SKU, la
  cantidad, el plazo, los montos en la moneda de la cuenta del proveedor reseller (BOB) y la razón social del cliente — nunca el
  NIT, el correo, el teléfono ni el dominio. Cuando se activa un pedido (justo después del pago o cuando se libera
  un pedido retenido por saldo del mayorista), el cliente recibe un aviso de "licencia activa" en su correo
  registrado, y un aviso de demora si se incumple el SLA de activación (transaccional, sobre su propio pedido
  pagado); solo los leads de WhatsApp, una vez aprobada la plantilla, reciben además la plantilla de WhatsApp de
  "licencia activa" (Meta recibe su número, nombre o razón social, dominio, plan y cantidad de usuarios).
- **Proveedor de hosting y de base de datos** elegido por quien despliega.

## Seguridad del tratamiento

Consulta [SECURITY.es.md](SECURITY.es.md) y [docs/threat-model.es.md](docs/threat-model.es.md).
