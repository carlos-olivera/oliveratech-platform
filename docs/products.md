# Product types (plugins)

[English](products.md) · [Español](products.es.md)

Everything product-specific lives behind the `ProductTypePlugin` interface
(`src/domain/products/plugin.ts`). Orders, quotes, charges, the ledger, the CRM and the knowledge base are
shared by all product types.

## The contract

| Member                                    | Purpose                                                                                                                                                                                                                                     |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`, `title`                           | Product type id (`[a-z0-9-]`, used in tools as `product_type`) and display title                                                                                                                                                            |
| `skus`                                    | `SkuDefinition[]`: `sku`, `title`, `pricingUnit` (`per_unit_month` = price × quantity × months, `per_unit` = price × quantity), optional `termsMonths` (allowed terms; any other term → `term_not_supported`), `minQuantity`, `maxQuantity` |
| `factsSchema`                             | Strict zod schema of customer-provided facts (flat scalars). Customer text is data: validate and normalize here.                                                                                                                            |
| `lifecycle`                               | `supports` (`new`, `renewal`), `cancellation: 'case_only'` (never automated), optional `manualRenewal` (paid renewals are held for a person, never provisioned), `notes`                                                                    |
| `checkEligibility(facts)`                 | Code decides eligibility before any quote: `{ eligible, reasons[], requiresHuman? }`. `requiresHuman` holds the order in `awaiting_human` with a `cap_review` task. Reasons are stable codes without PII.                                   |
| `confirmationFields`                      | Fields the customer must double-confirm (stated + read back) before provisioning: `name`, `description`, `schema`, optional `normalize`, optional `mustMatchFact` (the confirmed value must equal that fact used for eligibility)           |
| `validateConfirmation?(confirmed, facts)` | Cross-field checks; returns reason codes                                                                                                                                                                                                    |
| `requiredPolicyKeys`                      | Policy keys that must be disclosed and accepted before charging, in addition to `KB_REQUIRED_POLICY_KEYS`                                                                                                                                   |
| `kbDocIds`                                | Related KB document ids (product sheets, FAQs)                                                                                                                                                                                              |
| `provisioner`                             | `Provisioner.provision({ order, confirmed, idempotencyKey })` → `{ status: 'succeeded', externalRef }` (optionally `vendorDebitMinor`, `vendorAutoRenew` when the wholesaler reports them) or `{ status: 'failed', reason }`                |

## Writing a plugin

1. **Create the plugin** under `src/products/<type>/` implementing `ProductTypePlugin<Facts>`. Keep the
   facts schema `.strict()` and bounded.
2. **Register it** in the composition root `src/app.ts`:
   ```ts
   const products = new ProductRegistry()
     .register(createWorkspacePlugin({ … }))
     .register(myPlugin);
   ```
   Duplicate types throw at boot.
3. **Add price-table entries** for every SKU (`productType`, `sku`, `currency`, `unitPriceMinor`), and an
   FX entry (`from`, `to`, `rate`, `bufferBps`) if the list currency differs from `chargeCurrency`. In
   development edit a copy of `config/prices.example.json` (fictitious figures); in production load the
   real table with `pnpm board load-prices <file.json>` or `PRICE_TABLE_FILE`. A SKU without a price shows as
   `unavailable` in `get_prices` and cannot be quoted (`price_not_configured`).
   An entry may carry an optional `operation` (`new` | `renewal`). An entry without `operation` applies to
   both; if an operation-specific entry and a generic one exist, the operation-specific one wins. This lets
   a product price a renewal or transfer differently from a new sale. `get_prices` takes an optional
   `operation` (default `new`) and `create_quote` uses the quote's `operation`.
   An entry may also carry an optional `termMonths` (positive integer). For a requested term T, an entry with
   `termMonths === T` wins (operation-specific first, then generic); entries **without** `termMonths` apply only
   to the SKU's default term (the first element of `termsMonths`; SKUs without terms are unchanged). A
   non-default term is therefore quotable only with its own entry (`price_not_configured` otherwise) — it is never
   priced from another term. The unit price stays per user-month; billable units = quantity × term. Without
   `term_months`, `get_prices` returns one item per (SKU, offered term), labelled `term_months` / `term_label`;
   a non-default term without its own entry is not listed. `load-prices` validates the schema (duplicate
   term-specific entries are rejected) and warns about entries for terms not offered right now.
4. **Publish the required policies** in the KB for every key in `requiredPolicyKeys` (`kind: policy`,
   matching `policy_key`, optionally `product_type`). If any required policy is missing, `create_quote`
   **fails closed** with `policy_not_available`.
5. **Define confirmation fields.** Use `mustMatchFact` for anything that was used for eligibility
   (domain, phone number) so the customer cannot confirm different data than what was checked.
6. **Write the provisioner.** It runs only after a verified payment and confirmed data. Pass the provided
   `idempotencyKey` (`prov-<orderId>`) to the upstream API so a retry cannot double-provision. Return
   `failed` with a reason code instead of throwing; failures open a `provisioning_failure` board task and
   are never retried automatically. Until an integration exists, use `NotImplementedProvisioner`, which
   always fails with `provisioning_not_implemented:<type>` so paid orders escalate to humans.
7. **Add tests**: eligibility, facts validation, confirmation (including mismatches), provisioning success
   and failure.

Never let a plugin accept amounts: quantities and SKUs come from the agent, money comes from the price table.

## Included plugins

### `workspace` (productivity-suite seats, reseller)

- SKUs `ws-starter`, `ws-standard`, `ws-plus` (Business Plus seat), `ws-enterprise` (Enterprise Plus seat);
  `per_unit_month`, term 12 months (`termsMonths: [12]`; any other term → `term_not_supported`), quantity 1–300;
  supports `new` and `renewal` (`manualRenewal: true`: a paid renewal is held for a person, see below). With
  `WORKSPACE_MONTHLY_ENABLED=true` the four SKUs offer `[12, 1]` (12 stays the default). A SKU without a price
  entry in the active table is listed by `get_prices` as unavailable and cannot be quoted (`price_not_configured`).
- Facts: `{ domain }` (normalized lowercase, no trailing dot, validated hostname).
- Eligibility via a `DnsResolver` port (NS, MX, TXT): no records ⇒ `domain_not_resolvable`; MX host
  ending with one of `WORKSPACE_EXISTING_TENANT_MX_SUFFIXES` (Google mail servers) ⇒ **no automatic sale, manual
  review**: `eligible: false`, reasons `[google_mx_manual_review, google_mx_detected]`, with
  `details.customer_message` «Tu dominio tiene registros de Google en el DNS; puede ser una cuenta anterior. Una persona
  del equipo lo revisa contigo antes de activarlo. ¿Quieres que abra un caso para que te contacten?» and a `next_step`
  (open a case only if the customer accepts). The DNS cannot tell whether a licence is active or who sells it (an old
  or abandoned account leaves the same MX and `google-site-verification` records), so the copy claims neither.
  `create_quote` refuses with `google_mx_manual_review` and creates or reserves nothing (no order, quote, charge or
  balance reservation). Until 14 Dec 2026 the reasons were `[transfer_not_available,
existing_tenant_detected_transfer_required]` and the copy said the domain had Google Workspace with another provider.
  A domain our own customer already holds with us still renews: the customer's own renewal (same plan, not fewer
  seats, e.g. from Mi cuenta) proceeds; any other quote of our own customer for that domain is held for a person as
  before. No MX ⇒
  eligible with `no_mx_records_mail_setup_needed`.
- DNS resolver: `DNS_RESOLVER=node` (real DNS; required in production) or `offline`
  (`OfflineDevDnsResolver`: only reserved `.test` / `.example` domains exist, for local development).
  Unit tests use `StaticDnsResolver` with explicit zones.
- Confirmation fields: `domain` (must match the fact) and `adminEmail`, which must belong to the domain
  (`admin_email_must_belong_to_domain`).
- Required policy: `workspace-terms`. KB docs: `product.workspace.sheet`, `policy.workspace.terms`.
- Provisioning through the generic `WorkspaceWholesaler` port (`createSubscription` with domain, admin
  e-mail, SKU, seats, term, idempotency key). Funding or topping up the wholesaler balance is deliberately
  absent. Adapters: `ResellerProviderWorkspaceWholesaler` (wired in `app.ts` only with `OT_RC_ENABLED=true`, behind
  the balance gate: see [reseller-provider-balance.md](reseller-provider-balance.md)), `UnconfiguredWorkspaceWholesaler`
  (default otherwise, always fails with `wholesaler_not_configured` so orders escalate) and `FakeWholesaler`
  (tests, idempotent by key). The request carries the order `operation`; the reseller provider adapter refuses a
  renewal (`renewal_requires_manual`) and a missing/invalid term (`rc_term_missing`) without calling the provider.

#### Monthly plan — stage 1 (`WORKSPACE_MONTHLY_ENABLED`)

Owner decision: a prepaid **1-month** plan for the four workspace SKUs. Stage 1 sells and activates the **first
month only**; each later month is renewed **manually** by a person.

- **Off (default)**: exactly the annual-only behaviour (`termsMonths: [12]`).
- **On**: `termsMonths: [12, 1]`. A 1-month quote needs an explicit `termMonths: 1` price entry per SKU (else
  `price_not_configured`; never 1/12 of the annual price). `get_prices` then lists the monthly item
  (`term_months: 1`, `term_label: monthly`) next to the annual one; agents offer it only when it is listed.
- **First month**: a normal new order — the reseller provider's add-order call with `months=1`, `auto-renew=false`
  and `NoInvoice` (the provider sells Workspace with a 1-month tenure for add and renew). The subscription runs
  one month (`addMonthsLaPaz`: 31 January → 28/29 February).
- **Balance gate**: the wholesale cost uses the cost table's `monthly` figure (per seat); without it, the quote
  amount (`fallback_quote`), never the annual per-month cost ([reseller-provider-balance.md §2](reseller-provider-balance.md)).
- **Invoice**: one line with the monthly code (`GWS-…-MO`), `Cantidad` = users ([siat-invoicing.md §4](siat-invoicing.md)).
- **Renewals** (monthly and annual): never automatic. A paid renewal goes to `awaiting_human`
  (`renewal_requires_manual`, one `account_review` task); a person renews at the reseller provider panel and runs
  `pnpm board subscription-apply-order <orderId>` ([automatic-sale.md §1](automatic-sale.md)). Monthly
  subscriptions get only the 7- and 1-day renewal reminders; "Mi cuenta" renews them for 1 month by default.
- **Deferred to stage 2**: monthly cycles and a QR per cycle, automatic reminders (D-5/D-1/D0/D+3), suspension
  and closure notices, adding users to a monthly subscription, switching between monthly and annual, and the
  provider's automatic renew call.
- **To turn it on**: load a price table with `termMonths: 1` entries (`pnpm board load-prices`), optionally add
  `"monthly"` to `OT_RC_COST_TABLE_JSON` entries, check the monthly codes (`INVOICE_PRODUCT_CODES_JSON` keys
  `<type>/<sku>@1`), set `WORKSPACE_MONTHLY_ENABLED=true` and restart.

### `virtual-card` (stub)

- SKUs `vc-load-tier-a`, `vc-load-tier-b` (`per_unit`, quantity 1); supports `new` only. Facts: `holderIsAdult`,
  `intendedUse` (`online_subscriptions`, `online_shopping`, `advertising_platforms`, `other`). Not adult
  ⇒ not eligible; `other` ⇒ requires human review.
- Confirmation: `cardHolderName` (normalized uppercase). Required policy: `virtual-card-terms`.
- Provisioner: `NotImplementedProvisioner`.

### `mobile-topup` (stub)

- SKUs `topup-small`, `topup-medium` (denominations as SKUs, `per_unit`, quantity 1–5); supports `new` only. Facts: `operator`
  (`operator-a`, `operator-b`, `operator-c`), `phoneNumber` (normalized digits).
- Confirmation: `phoneNumber` and `operator`, both `mustMatchFact`. Required policy: `mobile-topup-terms`.
- Provisioner: `NotImplementedProvisioner`.

### `software-subscription` (stub)

- SKUs `sw-monthly` (term 1) and `sw-annual` (term 12), `per_unit_month`, quantity 1–50; supports `new`
  and `renewal`. Facts: `vendorProduct` (slug).
- Confirmation: `accountEmail`. No product-specific required policies (global ones still apply).
- Provisioner: `NotImplementedProvisioner`.
