# Tipos de producto (plugins)

[English](products.md) · [Español](products.es.md)

Todo lo específico de cada producto vive detrás de la interfaz `ProductTypePlugin`
(`src/domain/products/plugin.ts`). Los pedidos, las cotizaciones, los cobros, el libro mayor, el CRM y la base
de conocimiento son compartidos por todos los tipos de producto.

## El contrato

| Miembro                                   | Propósito                                                                                                                                                                                                                                                              |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`, `title`                           | Id del tipo de producto (`[a-z0-9-]`, usado en las herramientas como `product_type`) y título visible                                                                                                                                                                  |
| `skus`                                    | `SkuDefinition[]`: `sku`, `title`, `pricingUnit` (`per_unit_month` = precio × cantidad × meses, `per_unit` = precio × cantidad), `termsMonths` opcional (plazos permitidos; cualquier otro plazo → `term_not_supported`), `minQuantity`, `maxQuantity`                 |
| `factsSchema`                             | Esquema zod estricto de los datos que aporta el cliente (escalares planos). El texto del cliente es un dato: valídalo y normalízalo aquí.                                                                                                                              |
| `lifecycle`                               | `supports` (`new`, `renewal`), `cancellation: 'case_only'` (nunca automatizada), `manualRenewal` opcional (las renovaciones pagadas quedan retenidas para una persona, nunca se aprovisionan), `notes`                                                                 |
| `checkEligibility(facts)`                 | El código decide la elegibilidad antes de cualquier cotización: `{ eligible, reasons[], requiresHuman? }`. `requiresHuman` retiene el pedido en `awaiting_human` con una tarea `cap_review`. Los motivos son códigos estables sin PII.                                 |
| `confirmationFields`                      | Campos que el cliente debe confirmar dos veces (declarados + leídos de vuelta) antes del aprovisionamiento: `name`, `description`, `schema`, `normalize` opcional, `mustMatchFact` opcional (el valor confirmado debe ser igual a ese dato usado para la elegibilidad) |
| `validateConfirmation?(confirmed, facts)` | Verificaciones entre campos; devuelve códigos de motivo                                                                                                                                                                                                                |
| `requiredPolicyKeys`                      | Claves de políticas que deben divulgarse y aceptarse antes de cobrar, además de `KB_REQUIRED_POLICY_KEYS`                                                                                                                                                              |
| `kbDocIds`                                | Ids de documentos de la KB relacionados (fichas de producto, preguntas frecuentes)                                                                                                                                                                                     |
| `provisioner`                             | `Provisioner.provision({ order, confirmed, idempotencyKey })` → `{ status: 'succeeded', externalRef }` (opcionalmente `vendorDebitMinor`, `vendorAutoRenew` cuando el mayorista los reporta) o `{ status: 'failed', reason }`                                          |

## Escribir un plugin

1. **Crea el plugin** en `src/products/<type>/` implementando `ProductTypePlugin<Facts>`. Mantén el esquema de
   datos `.strict()` y acotado.
2. **Regístralo** en la raíz de composición `src/app.ts`:
   ```ts
   const products = new ProductRegistry()
     .register(createWorkspacePlugin({ … }))
     .register(myPlugin);
   ```
   Los tipos duplicados lanzan un error al arrancar.
3. **Agrega entradas en la tabla de precios** para cada SKU (`productType`, `sku`, `currency`, `unitPriceMinor`),
   y una entrada de tipo de cambio (`from`, `to`, `rate`, `bufferBps`) si la moneda de lista difiere de
   `chargeCurrency`. En desarrollo edita una copia de `config/prices.example.json` (cifras ficticias); en
   producción carga la tabla real con `pnpm board load-prices <file.json>` o `PRICE_TABLE_FILE`. Un SKU sin
   precio aparece como `unavailable` en `get_prices` y no se puede cotizar (`price_not_configured`).
   Una entrada puede llevar un `operation` opcional (`new` | `renewal`). Una entrada sin `operation` se aplica
   a ambos; si existen una entrada específica de la operación y una genérica, gana la específica. Esto permite
   que un producto tenga un precio distinto para una renovación o un traspaso que para una venta nueva.
   `get_prices` acepta un `operation` opcional (por defecto `new`) y `create_quote` usa el `operation` de la
   cotización.
   Una entrada también puede llevar un `termMonths` opcional (entero positivo). Para un plazo pedido T, gana una
   entrada con `termMonths === T` (primero la específica de la operación, luego la genérica); las entradas **sin**
   `termMonths` se aplican solo al plazo por defecto del SKU (el primer elemento de `termsMonths`; los SKU sin
   plazos no cambian). Un plazo que no es el por defecto solo se puede cotizar con su propia entrada
   (`price_not_configured` si no) — nunca se cotiza con el precio de otro plazo. El precio unitario sigue siendo
   por usuario-mes; unidades facturables = cantidad × plazo. Sin `term_months`, `get_prices` devuelve un ítem por
   (SKU, plazo ofrecido), etiquetado con `term_months` / `term_label`; un plazo no por defecto sin entrada propia
   no se lista. `load-prices` valida el esquema (rechaza entradas duplicadas por plazo) y advierte sobre entradas
   de plazos que hoy no se ofrecen.
4. **Publica las políticas requeridas** en la KB para cada clave de `requiredPolicyKeys` (`kind: policy`, con el
   `policy_key` correspondiente y, opcionalmente, `product_type`). Si falta alguna política requerida,
   `create_quote` **falla cerrado** con `policy_not_available`.
5. **Define los campos de confirmación.** Usa `mustMatchFact` para todo lo que se usó en la elegibilidad
   (dominio, número de teléfono), de modo que el cliente no pueda confirmar datos distintos de los que se
   verificaron.
6. **Escribe el aprovisionador.** Se ejecuta solo después de un pago verificado y de datos confirmados. Pasa la
   `idempotencyKey` proporcionada (`prov-<orderId>`) a la API externa para que un reintento no pueda aprovisionar
   dos veces. Devuelve `failed` con un código de motivo en lugar de lanzar una excepción; los fallos abren una
   tarea `provisioning_failure` en el directorio (board) y nunca se reintentan automáticamente. Mientras no
   exista una integración, usa `NotImplementedProvisioner`, que siempre falla con
   `provisioning_not_implemented:<type>` para que los pedidos pagados se escalen a personas.
7. **Agrega pruebas**: elegibilidad, validación de datos, confirmación (incluidas las discrepancias), éxito y
   fallo del aprovisionamiento.

Nunca permitas que un plugin acepte montos: las cantidades y los SKU vienen del agente, el dinero viene de la
tabla de precios.

## Plugins incluidos

### `workspace` (licencias de suite de productividad, reventa)

- SKUs `ws-starter`, `ws-standard`, `ws-plus` (licencia Business Plus), `ws-enterprise` (licencia Enterprise
  Plus); `per_unit_month`, plazo de 12 meses (`termsMonths: [12]`; cualquier otro plazo → `term_not_supported`),
  cantidad 1–300; soporta `new` y `renewal` (`manualRenewal: true`: una renovación pagada queda retenida para una
  persona, ver abajo). Con `WORKSPACE_MONTHLY_ENABLED=true` los cuatro SKU ofrecen `[12, 1]` (12 sigue siendo el
  plazo por defecto). Un SKU sin entrada de precio en la tabla
  activa aparece en `get_prices` como no disponible y no se puede cotizar (`price_not_configured`).
- Datos: `{ domain }` (normalizado en minúsculas, sin punto final, hostname validado).
- Elegibilidad mediante un puerto `DnsResolver` (NS, MX, TXT): sin registros ⇒ `domain_not_resolvable`; host
  MX que termina en uno de los sufijos de `WORKSPACE_EXISTING_TENANT_MX_SUFFIXES` (servidores de correo de Google) ⇒
  **sin venta automática, revisión manual**: `eligible: false`, motivos `[google_mx_manual_review,
google_mx_detected]`, con `details.customer_message` «Tu dominio tiene registros de Google en el DNS; puede ser una
  cuenta anterior. Una persona del equipo lo revisa contigo antes de activarlo. ¿Quieres que abra un caso para que te
  contacten?» y un `next_step` (abrir un caso solo si el cliente acepta). El DNS no muestra si hay una licencia activa
  ni con quién (una cuenta anterior o abandonada deja los mismos registros MX y `google-site-verification`), así que el
  texto no afirma ninguna de las dos cosas. `create_quote` se niega con `google_mx_manual_review` y no crea ni reserva
  nada (ni pedido, ni cotización, ni cobro, ni reserva de saldo). Hasta el 14 dic 2026 los motivos eran
  `[transfer_not_available, existing_tenant_detected_transfer_required]` y el texto decía que el dominio tenía Google
  Workspace con otro proveedor. Un dominio que nuestro propio cliente ya tiene con nosotros se sigue renovando: la
  renovación propia del cliente (mismo plan, no menos usuarios, p. ej. desde Mi cuenta) sigue; cualquier
  otra cotización de nuestro propio cliente para ese dominio queda retenida para una persona como antes. Sin MX ⇒
  elegible con `no_mx_records_mail_setup_needed`.
- Resolvedor DNS: `DNS_RESOLVER=node` (DNS real; obligatorio en producción) u `offline`
  (`OfflineDevDnsResolver`: solo existen dominios reservados `.test` / `.example`, para desarrollo local). Las
  pruebas unitarias usan `StaticDnsResolver` con zonas explícitas.
- Campos de confirmación: `domain` (debe coincidir con el dato) y `adminEmail`, que debe pertenecer al dominio
  (`admin_email_must_belong_to_domain`).
- Política requerida: `workspace-terms`. Documentos de la KB: `product.workspace.sheet`,
  `policy.workspace.terms`.
- Aprovisionamiento a través del puerto genérico `WorkspaceWholesaler` (`createSubscription` con dominio, correo
  del administrador, SKU, licencias, plazo, clave de idempotencia). Fondear o recargar el saldo del mayorista
  está ausente a propósito. Adaptadores: `ResellerProviderWorkspaceWholesaler` (conectado en `app.ts` solo con
  `OT_RC_ENABLED=true`, detrás de la compuerta de saldo: ver [reseller-provider-balance.es.md](reseller-provider-balance.es.md)),
  `UnconfiguredWorkspaceWholesaler` (por defecto en los demás casos; siempre falla con
  `wholesaler_not_configured` para que los pedidos se escalen) y `FakeWholesaler` (pruebas, idempotente por
  clave). La solicitud lleva la `operation` del pedido; el adaptador del proveedor reseller rechaza una renovación
  (`renewal_requires_manual`) y un plazo ausente o inválido (`rc_term_missing`) sin llamar al proveedor.

#### Plan mensual — etapa 1 (`WORKSPACE_MONTHLY_ENABLED`)

Decisión del dueño: un plan prepago de **1 mes** para los cuatro SKU de workspace. La etapa 1 vende y activa
**solo el primer mes**; cada mes siguiente lo renueva **manualmente** una persona.

- **Apagado (por defecto)**: exactamente el comportamiento solo anual (`termsMonths: [12]`).
- **Encendido**: `termsMonths: [12, 1]`. Una cotización de 1 mes requiere una entrada de precio explícita
  `termMonths: 1` por SKU (si no, `price_not_configured`; nunca 1/12 del precio anual). `get_prices` lista
  entonces el ítem mensual (`term_months: 1`, `term_label: monthly`) junto al anual; los agentes lo ofrecen solo
  cuando aparece.
- **Primer mes**: un pedido nuevo normal — la llamada de alta de pedido del proveedor reseller con `months=1`,
  `auto-renew=false` y `NoInvoice` (el proveedor vende Workspace con plazo de 1 mes para alta y renovación). La
  suscripción dura un mes (`addMonthsLaPaz`: 31 de enero → 28/29 de febrero).
- **Control de saldo**: el costo mayorista usa la cifra `monthly` de la tabla de costos (por puesto); sin ella,
  el monto de la cotización (`fallback_quote`), nunca el costo mensual del plan anual
  ([reseller-provider-balance.es.md §2](reseller-provider-balance.es.md)).
- **Factura**: una línea con el código mensual (`GWS-…-MO`), `Cantidad` = usuarios
  ([siat-invoicing.es.md §4](siat-invoicing.es.md)).
- **Renovaciones** (mensuales y anuales): nunca automáticas. Una renovación pagada pasa a `awaiting_human`
  (`renewal_requires_manual`, una tarea `account_review`); una persona renueva en el panel del proveedor reseller y
  ejecuta `pnpm board subscription-apply-order <orderId>` ([automatic-sale.es.md §1](automatic-sale.es.md)). Las
  suscripciones mensuales reciben solo los recordatorios de 7 y 1 día; "Mi cuenta" las renueva por 1 mes por
  defecto.
- **Diferido a la etapa 2**: ciclos mensuales y un QR por ciclo, recordatorios automáticos (D-5/D-1/D0/D+3),
  avisos de suspensión y cierre, agregar usuarios a una suscripción mensual, cambiar entre mensual y anual, y la
  llamada automática de renovación del proveedor.
- **Para encenderlo**: cargar una tabla de precios con entradas `termMonths: 1` (`pnpm board load-prices`),
  opcionalmente agregar `"monthly"` a las entradas de `OT_RC_COST_TABLE_JSON`, revisar los códigos mensuales
  (claves `<type>/<sku>@1` de `INVOICE_PRODUCT_CODES_JSON`), definir `WORKSPACE_MONTHLY_ENABLED=true` y reiniciar.

### `virtual-card` (stub)

- SKUs `vc-load-tier-a`, `vc-load-tier-b` (`per_unit`, cantidad 1); solo soporta `new`. Datos: `holderIsAdult`,
  `intendedUse` (`online_subscriptions`, `online_shopping`, `advertising_platforms`, `other`). Si no es mayor
  de edad ⇒ no elegible; `other` ⇒ requiere revisión humana.
- Confirmación: `cardHolderName` (normalizado en mayúsculas). Política requerida: `virtual-card-terms`.
- Aprovisionador: `NotImplementedProvisioner`.

### `mobile-topup` (stub)

- SKUs `topup-small`, `topup-medium` (denominaciones como SKU, `per_unit`, cantidad 1–5); solo soporta `new`.
  Datos: `operator` (`operator-a`, `operator-b`, `operator-c`), `phoneNumber` (normalizado a dígitos).
- Confirmación: `phoneNumber` y `operator`, ambos con `mustMatchFact`. Política requerida:
  `mobile-topup-terms`.
- Aprovisionador: `NotImplementedProvisioner`.

### `software-subscription` (stub)

- SKUs `sw-monthly` (plazo 1) y `sw-annual` (plazo 12), `per_unit_month`, cantidad 1–50; soporta `new` y
  `renewal`. Datos: `vendorProduct` (slug).
- Confirmación: `accountEmail`. Sin políticas requeridas específicas del producto (las globales siguen
  aplicando).
- Aprovisionador: `NotImplementedProvisioner`.
