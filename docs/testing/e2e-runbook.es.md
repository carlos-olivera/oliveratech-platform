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
herramientas): una credencial exportada en tu shell nunca llega a una imagen ni a un contenedor. Solo pasan los
nombres de las variables, y la verificación previa rechaza la corrida si alguno es el nombre de una credencial
de producción (o una clave del modelo, de ElevenLabs o de la plataforma de hosting): quítala o corre
`env -i PATH="$PATH" HOME="$HOME" pnpm e2e`. T3 rechaza `RAILWAY_TOKEN` / `RAILWAY_API_TOKEN` en el shell.

Dos fases, con la plataforma reiniciada entre ambas: `default` (valores de producción, incluidos
`OT_RC_ADMIN_SETUP_ENABLED=true` y `WORKSPACE_EXISTING_TENANT_MX_SUFFIXES=google.com,googlemail.com`, variables de
producción desde el 11 dic 2026) y `variant` (`OT_WA_REQUIRE_CONTACT_EMAIL=false`). Los reintentos de la cuenta de administrador se adelantan con una mutación registrada en la base
y luego corre el CLI real `rc-workspace-setup` en la imagen de la plataforma (ver `mutations` en `report.json`).
Esperado sobre `feat/payment-feedback-resume-v2` con las variables de producción del 11 dic 2026: 66 pass y 3 expected-fail
(S-WH-06B F6 residual, S-UTM-01 F7, S-PAY-04B R5); S-XFER-01 (F5) y S-STATUS-01 (B6, estado de pago público) pasan.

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
por un túnel rápido, conversa en modo texto y borra las copias al final (también con Ctrl-C). En WhatsApp el agente
ofrece primero el enlace web: P-WA lo rechaza y compra por WhatsApp, P-WA-LINK lo acepta (sin QR por WhatsApp); ambas
exigen que el enlace haya llegado al cliente (`web_link_offered_and_delivered`). Las personas de
«ya pagué» crean antes un pedido pagado por MCP dentro del sandbox (`e2e/runner/precondition.ts`). Después de
`E2E_KEEP=1 pnpm e2e` el sandbox queda con los valores de la fase `variant`. Las llamadas de la persona web al
modelo salen del host por el socket unix del llm-gateway en el directorio de la corrida (TLS verificado con la
CA de la corrida); el host nunca llama a una dirección interna del sandbox.

Hosts cuyas redes bridge de Docker no tienen salida: `E2E_COMPOSE_EXTRA=<archivo>` agrega un archivo compose
más (fuera del repositorio; ejemplo en la versión en inglés: `llm-gateway` y `tunnel` con `network_mode: host`).

Si el túnel rápido de trycloudflare responde HTTP 429 (límite de uso), el driver lo informa y se detiene.
Alternativas: reintentar más tarde, un **túnel con nombre de Cloudflare** (gratis; crearlo requiere aprobación
del dueño) con `E2E_TUNNEL_URL=https://<host>`, o correr T3 desde un host Docker normal o un runner de CI.
