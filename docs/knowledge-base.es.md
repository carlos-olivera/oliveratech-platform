# Base de conocimiento

[English](knowledge-base.md) · [Español](knowledge-base.es.md)

La base de conocimiento (KB) contiene las **explicaciones** del negocio: políticas, preguntas frecuentes,
guiones, fichas de producto y resúmenes de contratos. Los agentes la consultan con `search_knowledge` y
`get_policy`; las cotizaciones adjuntan las versiones exactas de las políticas que el cliente debe aceptar.

> **REGLA ESTRICTA.** Los precios, los tipos de cambio, los buffers, los montos y el vencimiento de las
> cotizaciones, el estado de pago o de activación, los saldos y las cifras del libro mayor **nunca** viven en
> la KB. El texto de una política puede explicar _cómo_ funciona la cotización, nunca el monto. Los agentes
> obtienen cifras y estados solo de `get_prices`, `get_quote` y `get_order_status`.

## Formato de los documentos

Un archivo markdown por documento: front-matter YAML y luego un cuerpo markdown (de al menos 20 caracteres).
Esquema: `src/domain/kb/document.ts` (se rechazan las claves desconocidas).

```markdown
---
doc_id: policy.quote-validity.en
kind: policy
title: Quote and charge validity
locale: en
product_type: null
policy_key: quote-validity
source: Contract template v1
valid_from: 2026-12-01T00:00:00Z
facts:
  expired_qr_never_reopened: true
---

## How a quote works

Every quote has a limited validity computed by the system and shown in the quote itself…
```

| Campo          | Obligatorio | Reglas                                                                                                                                                                    |
| -------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `doc_id`       | sí          | `^[a-z0-9][a-z0-9._-]{2,120}$`; estable entre versiones; único dentro de un corpus                                                                                        |
| `kind`         | sí          | `policy`, `faq`, `script`, `product_sheet`, `contract_summary`                                                                                                            |
| `title`        | sí          | 3–200 caracteres                                                                                                                                                          |
| `locale`       | sí          | `es`, `en`, `es-BO`, …                                                                                                                                                    |
| `product_type` | no          | id del tipo de producto, o `null` para documentos globales                                                                                                                |
| `policy_key`   | no          | `^[a-z0-9-]{2,80}$`; **solo para `kind: policy`**; clave que usan `get_policy` y la divulgación en la cotización (p. ej., `refunds`, `quote-validity`, `workspace-terms`) |
| `source`       | sí          | etiqueta de procedencia (contrato, versión), 1–300 caracteres                                                                                                             |
| `valid_from`   | no          | fecha/hora ISO; por defecto, el momento de publicación                                                                                                                    |
| `facts`        | no          | mapa de claves `snake_case` a valores escalares (cadena ≤ 200, número, booleano); hechos normativos versionados junto con el documento                                    |

Los archivos que empiezan con `_` y `README.md` se ignoran. Ejemplos (ficticios): `kb/examples/`.

## Secuencia de compra de los ejemplos

Los ejemplos de `kb/examples/` son plantillas ficticias («Example Reseller»); las cifras y los estados
salen siempre de las herramientas, nunca de la KB. Describen la misma secuencia de compra para el chat web
y WhatsApp:

1. Elegibilidad (producto, cantidad, dominio).
2. Cotización (total y vigencia, del sistema).
3. Aceptación explícita de las condiciones.
4. Correo del administrador en el dominio del cliente, pedido solo y antes del pago.
5. Datos de factura (NIT o CI y razón social); en blanco significa sin factura y nunca bloquea la compra.
6. Contacto (web: correo obligatorio, celular opcional; WhatsApp: el número es el contacto, correo
   opcional), leído de vuelta y confirmado. Por voz, los datos se escriben en el chat, no se dictan.
7. QR. Si falla: sin cobro, un reintento con la misma cotización y luego una persona o más tarde.
8. Avisos por correo de pago confirmado y de licencia activa (no se prometen avisos por WhatsApp hasta que
   estén habilitados).
9. Creación de la cuenta del administrador, verificación del dominio (TXT) y registros MX en el DNS del
   cliente.

Nunca se emite el QR sin un contacto confirmado.

## Versionado y vigencia

- La publicación es **idempotente por hash de contenido**: sha256 sobre el contenido normalizado y cada campo
  con significado (`doc_id`, kind, título, locale, tipo de producto, clave de política, fuente, hechos
  ordenados). Un documento sin cambios se reporta como `unchanged`.
- Un documento modificado se convierte en una nueva **versión** (n+1) con estado `active`; la versión anterior
  se retira con `valid_to` = el nuevo `valid_from` (si el nuevo `valid_from` no es posterior al anterior, se usa
  el momento de publicación). Solo existe una versión activa por `doc_id`.
- `as_of` (en `search_knowledge` y `get_policy`) selecciona las versiones que estaban vigentes en ese instante,
  así puedes responder "¿qué decía la política cuando el cliente compró?".
- Las cotizaciones guardan `{doc_id, version, content_hash}` de cada política divulgada; `accept_quote_terms`
  debe devolverlos exactamente.

## Recuperación

1. Los documentos se dividen en fragmentos (~900 caracteres, por encabezados/párrafos), cada uno precedido del
   título y del encabezado más cercano.
2. Cada fragmento se convierte en embedding (`vector(256)`, índice HNSW coseno de pgvector) y se indexa como
   `tsvector` (GIN).
3. Una consulta recupera candidatos por similitud vectorial y por ranking de texto completo entre los documentos
   vigentes en `as_of`, filtrados por tipo de producto y locale (si nada coincide, recurre a cualquier locale).
4. Los rankings se combinan con **reciprocal rank fusion** (k = 60).
5. Confianza por fragmento = 0,6 × similitud vectorial + 0,4 × cobertura de términos de la consulta.
6. Si la confianza más alta está por debajo de `KB_MIN_CONFIDENCE`, la respuesta es `confirmed: false` sin
   fragmentos y con la indicación de no responder y ofrecer un traspaso a una persona / `escalate_to_human`. De
   lo contrario se devuelven hasta 4 fragmentos con citas (`doc_id`, `version`, `chunk_id`, `title`, `kind`,
   `product_type`, `valid_from`, `valid_to`, `content_hash`).
7. Cada respuesta incluye `as_of`, `structured_data_notice` y `use_tools_for` (p. ej., `["get_prices"]` cuando
   la consulta pregunta por un precio, `["get_order_status"]` cuando pregunta por el estado de un pago/pedido).

`get_policy` devuelve la política vigente para una clave (primero la específica del producto, luego la global;
prefiriendo el locale solicitado), o `confirmed: false` si no existe ninguna.

`KB_MIN_CONFIDENCE` vale por defecto **0.30**, ajustado para el embedder local por hashing. **Vuelve a
ajustarlo al cambiar a un modelo de embeddings real** (puntúa un conjunto de preguntas conocidas y de preguntas
no relacionadas y elige un umbral que las separe).

## Linter (sin cifras)

`src/domain/kb/lint.ts` rechaza un documento si su título, contenido o hechos coinciden con alguna regla:

| Regla                                               | Detecta                                                                                                 |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `currency_before_number` / `number_before_currency` | palabras o símbolos de moneda junto a números (Bs, BOB, USD, $, €, dólares, bolivianos, …)              |
| `price_keyword_with_number`                         | palabras de precio/costo/monto seguidas de un número                                                    |
| `fx_rate`                                           | palabras de tipo de cambio seguidas de un número                                                        |
| `percentage_markup`                                 | buffer/margen/comisión/fee/descuento seguido de un porcentaje                                           |
| `percentage_before_markup`                          | un porcentaje seguido de buffer/margen/comisión/fee/descuento                                           |
| `balance_or_ledger_figure`                          | palabras de saldo/libro mayor seguidas de un número                                                     |
| `money_fact`                                        | un valor numérico en `facts` bajo una clave relacionada con dinero (price, fee, buffer, rate, balance…) |

Escribe las duraciones y cantidades en palabras, o déjalas fuera de la KB cuando parezcan cifras; si una regla
salta con un texto legítimo, reformúlalo.

## Comandos

```bash
pnpm kb:lint [--dir kb/examples]
```

Parsea el front-matter y aplica el linter en memoria (sin base de datos). Imprime `{ ok, documents, rejected }`;
código de salida 2 si algo se rechaza.

```bash
pnpm kb:sync --dir <path> [--source <label>] [--dry-run]
```

- Publica los documentos nuevos o modificados (idempotente por hash de contenido); los que no cambiaron se
  reportan.
- `--source` (por defecto `private`) etiqueta el corpus; los documentos de **la misma fuente** que ya no están
  en el directorio se **retiran**. Los documentos de otras fuentes no se tocan.
- Si **algún** archivo es inválido o el linter lo rechaza, **no se retira nada** (un corpus roto no debe
  eliminar políticas en silencio) y el código de salida es **2**.
- `--dry-run` solo parsea y aplica el linter (funciona sin base de datos). En otro caso se requiere
  `STORAGE=postgres`.
- Imprime un reporte: `published`, `unchanged`, `retired`, `rejected`.

## Ejecutar la sincronización como job

El corpus real es privado y vive fuera de git (`kb/private/` está en git-ignore). Móntalo en solo lectura en un
contenedor de un solo uso que use la misma imagen y el mismo entorno que el servicio:

```bash
# run inside the application image, with the corpus mounted at /app/kb/private
node dist/cli/kb-sync.js --dir /app/kb/private --source private --dry-run   # validate
node dist/cli/kb-sync.js --dir /app/kb/private --source private             # publish
```

Trata el código de salida 2 como un job fallido. Solo los operadores (el directorio) ejecutan la
sincronización; los agentes no tienen ninguna vía de escritura en la KB. `KB_SEED_EXAMPLES=true` carga
`kb/examples/` al arrancar, para desarrollo, y se rechaza en producción.

## Embeddings

| `EMBEDDINGS_PROVIDER`   | Comportamiento                                                                                                                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hashing` (por defecto) | Feature hashing local determinista (unigramas, bigramas, trigramas de caracteres). Sin red; calidad léxica más que semántica. Etiqueta del modelo `local-hashing-v1`.                                   |
| `openai-compatible`     | `POST {EMBEDDINGS_BASE_URL}/embeddings` con `EMBEDDINGS_API_KEY` y `EMBEDDINGS_MODEL`, solicitando `dimensions = EMBEDDINGS_DIM`. El texto de los documentos y las consultas se envían a ese proveedor. |

Con `STORAGE=postgres`, `EMBEDDINGS_DIM` debe ser **256** (la columna es `vector(256)`; cambiarlo requiere una
migración). Cada versión de documento registra el `embedding_model` que produjo sus vectores: después de
cambiar de proveedor o de modelo, basta con ejecutar de nuevo `pnpm kb:sync` — los documentos sin cambios cuyo
embedding se hizo con otro modelo se vuelven a procesar como una nueva versión (la idempotencia es por hash de
contenido **y** modelo). Luego vuelve a ajustar `KB_MIN_CONFIDENCE`.

## Políticas requeridas

`KB_REQUIRED_POLICY_KEYS` (por defecto `refunds,quote-validity`) más las `requiredPolicyKeys` de cada plugin de
producto deben estar publicadas para que la cotización funcione; de lo contrario `create_quote` falla con
`policy_not_available`.
