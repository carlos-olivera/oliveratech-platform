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
| `lifecycle`                               | `supports` (`new`, `renewal`), `cancellation: 'case_only'` (nunca automatizada), `notes`                                                                                                                                                                               |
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
  Plus); `per_unit_month`, plazo de 12 meses únicamente (`termsMonths: [12]`; cualquier otro plazo →
  `term_not_supported`), cantidad 1–300; soporta `new` y `renewal`. Un SKU sin entrada de precio en la tabla
  activa aparece en `get_prices` como no disponible y no se puede cotizar (`price_not_configured`).
- Datos: `{ domain }` (normalizado en minúsculas, sin punto final, hostname validado).
- Elegibilidad mediante un puerto `DnsResolver` (NS, MX, TXT): sin registros ⇒ `domain_not_resolvable`; host
  MX que termina en uno de los sufijos de `WORKSPACE_EXISTING_TENANT_MX_SUFFIXES` ⇒ elegible solo mediante un
  flujo de traspaso a cargo de personas (`existing_tenant_detected_transfer_required`, requiere intervención
  humana: la cotización queda retenida); sin MX ⇒ elegible con `no_mx_records_mail_setup_needed`.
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
  clave).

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
