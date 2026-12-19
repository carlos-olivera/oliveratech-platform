# Cómo contribuir

[English](CONTRIBUTING.md) · [Español](CONTRIBUTING.es.md)

Gracias por tu interés. Este proyecto maneja flujos de dinero reales impulsados por agentes de IA, así que la
exigencia para los cambios en la ruta del dinero es deliberadamente alta.

## Configuración

```bash
pnpm install            # Node.js >= 20.19, pnpm según la versión fijada en package.json
cp .env.example .env    # nunca hagas commit de .env
KB_SEED_EXAMPLES=true DEV_BOOTSTRAP_AGENTS=true DNS_RESOLVER=offline pnpm dev
```

Para los tests de integración, inicia PostgreSQL con pgvector y apunta `DATABASE_URL` hacia él:

```bash
docker run --rm -d -p 5432:5432 -e POSTGRES_PASSWORD=dev pgvector/pgvector:pg17
export DATABASE_URL=postgres://postgres:dev@localhost:5432/postgres
```

## Verificaciones (deben pasar antes de fusionar un PR)

```bash
pnpm lint          # eslint (con tipos) + prettier --check
pnpm check:links   # comprueba destinos y secciones de Markdown sin red
pnpm typecheck
pnpm test          # unitarios; también de integración cuando DATABASE_URL está definida
pnpm kb:lint       # si modificaste kb/
```

`pnpm format` aplica Prettier.

## Convenciones

- **El dinero se expresa en unidades menores enteras** más un código ISO-4217. Nunca uses floats para montos;
  los tipos de cambio son micros en punto fijo y los buffers son puntos básicos. Convierte a decimales del
  proveedor solo con `minorToDecimalString` / `decimalToMinor`.
- **Ninguna herramienta MCP puede aceptar montos, precios, tipo de cambio, moneda, estado de pago ni estado del
  pedido** como entrada, y ninguna herramienta puede tener una capacidad prohibida (`src/mcp/capabilities.ts`).
  Las herramientas nuevas necesitan: un esquema zod estricto, etiquetas de capacidad, una concesión explícita de
  rol en `src/mcp/roles.ts` y tests.
- **Los estados del pedido cambian solo mediante la máquina de estados**
  (`src/domain/order/state-machine.ts`); `paid` solo desde la ruta del webhook verificado.
- **Todo cambio en la ruta del dinero necesita tests**: cotización, cobro, verificación de webhooks, eventos de
  pago, liquidación, libro mayor, aprovisionamiento. Incluye las rutas de fallo (fallar cerrado, escalamiento).
- **Sin cifras en la KB.** Precios, tipos de cambio, saldos o estados en `kb/` hacen fallar el linter.
- **Las migraciones son de solo anexado.** `migrations/001_init.sql` está congelada desde la primera versión
  pública: todo cambio de esquema es una nueva `migrations/NNN_description.sql` (número siguiente, idempotente
  cuando sea posible, p. ej. `ADD COLUMN IF NOT EXISTS`) más una nueva entrada en `migrations/checksums.json`.
  Nunca edites una migración existente ni su checksum: el test unitario y `migrate()` lo rechazan (consulta
  docs/deployment.es.md). Recuerda que el adaptador en memoria y el adaptador de Postgres deben cambiar juntos,
  con un test de integración.
- **Sin datos reales en fixtures, ejemplos ni documentación**: ni precios, nombres, números de teléfono,
  correos, direcciones, ids de comercio/cuenta, API keys o secretos de webhook reales. Usa marcadores de
  posición evidentes (`pbk_test_REPLACE_ME`, `whsec_REPLACE_ME`, `example-customer.test`).
- Mantén las suposiciones sobre el contrato del proveedor marcadas con `TODO-sync-with-kaia-pay` hasta que se
  verifiquen.
- Logs: pasa identificadores, nunca datos personales ni secretos; el logger redacta, pero no dependas de eso.
- TypeScript strict, módulos ES, `import type` para los tipos.

## Pull requests

Flujo simple, sin CLA y sin firma DCO:

1. Haz un fork, crea una rama y haz commits enfocados.
2. Abre un PR que describa el cambio, su riesgo para la ruta del dinero (si lo hay) y cómo se probó.
3. Un mantenedor lo revisa; la CI debe estar en verde.

Al contribuir aceptas que tu contribución se licencia bajo la Licencia MIT de este repositorio.

Problemas de seguridad: no abras un PR ni un issue — consulta [SECURITY.es.md](SECURITY.es.md).
Conducta: [CODE_OF_CONDUCT.es.md](CODE_OF_CONDUCT.es.md).
