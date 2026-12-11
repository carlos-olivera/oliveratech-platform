# Sandbox E2E — guía de operación

[English](e2e-runbook.md) · [Español](e2e-runbook.es.md)

Diseño y razones: [e2e-sandbox.md](e2e-sandbox.md) (en inglés).

## T1 + T2 (sin secretos, ~3 min después de construir las imágenes)

```bash
pnpm e2e              # construye la imagen de la plataforma (Dockerfile del repo) y la de herramientas, corre todo y lo baja
pnpm e2e:contract     # solo T1 (vitest, sin Docker)
```

Opciones: `E2E_SKIP_BUILD=1`, `E2E_KEEP=1` (deja el sandbox arriba; `bash e2e/run.sh down` lo elimina),
`E2E_SCENARIOS=S-PAY,S-RC-05`, `E2E_STRICT=1` (un acierto inesperado hace fallar la corrida), `E2E_DB_SSL=true`.

La corrida se vuelve a ejecutar en un entorno limpio (solo sobreviven las variables `E2E_*` y las rutas de
herramientas): una credencial exportada en tu shell nunca llega a una imagen ni a un contenedor.

Resultado: `e2e/out/<run-id>/report.md` y `report.json` (ignorados por git; copia en `e2e/out/latest/`).
`xfail` = bug conocido o decisión pendiente todavía presente; `xpass` = ya no falla: quita la marca;
`fail` = regresión o problema del sandbox.

## Overlay del operador (opcional, nunca se sube)

`e2e/.local/overlay.env` puede fijar las cifras reales no secretas (topes, vigencia de cotización, límite de
frecuencia, márgenes del proveedor reseller, tipo de cambio de respaldo). Solo esas variables pasan.

## T3 — conversaciones (manual / nocturno, cuesta dinero)

```bash
pnpm e2e:conversation --dry-run
E2E_KEEP=1 pnpm e2e
# solo en TU shell: ELEVENLABS_API_KEY, ELEVENLABS_LIVE_AGENT_ID, OT_OPENAI_API_KEY
E2E_RUN_DIR=<directorio de la corrida> pnpm e2e:conversation --personas P-HAPPY,P-XFER --runs 3
bash e2e/run.sh down
```

Crea copias `ot-e2e-…` del agente web (cualquier otro nombre se rechaza), expone solo `POST /mcp` del sandbox
por un túnel rápido, conversa en modo texto y borra las copias al final (también con Ctrl-C).
