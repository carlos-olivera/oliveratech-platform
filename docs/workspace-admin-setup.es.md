# Cuenta de administrador de Google Workspace después del pedido al proveedor reseller

[English](workspace-admin-setup.md)

Detrás de `OT_RC_ADMIN_SETUP_ENABLED` (por defecto `false`; requiere `OT_RC_ENABLED=true`). Con la bandera apagada
todo funciona como antes. Detalle completo (estados, fallos, datos): versión en inglés.

## Resumen

- **Antes del pago** (paso del administrador, doble confirmación con relectura): correo del administrador (de tu
  dominio), `adminFirstName` y `adminLastName`, en una sola pregunta corta: «¿Cuál es el nombre y apellido del
  administrador?». Nunca se pide una contraseña.
- **`issue_charge`** rechaza un pedido NUEVO de Workspace (sin cobro) con `workspace_admin_data_missing`
  (`missing` / `invalid` / `customer_message` / `next_step`) si faltan nombre o apellido, o si no hay un correo de contacto FUERA del
  dominio del cliente. Se revisa justo después de los datos de contacto (`datos_contacto_faltantes`), así se
  mantiene el orden aprobado: correo y nombre del administrador → factura → contacto → QR.
- **Correo de contacto** (`alternate-email-address`): primero el correo confirmado en el paso de contacto del
  pedido (`set_contact_details`, tabla `order_contacts`); luego los correos de la cuenta del cliente, el correo del
  lead y el correo de la factura. Se usa el primero que no sea del dominio del cliente.
- **Después del pedido al proveedor reseller** (activación directa y liberación posterior por saldo): llamada
  `admin/add.json` una sola vez por pedido (`order-id`, correo, nombre, apellido, `alternate-email-address` = correo
  de contacto, `name`, `company` = razón social → nombre completo → dominio, `zip` = `0000`). Reintentos con espera
  exponencial solo ante errores transitorios, leyendo antes el detalle del pedido; error permanente → `failed` +
  tarea del tablero; el cliente ve «en configuración».
- **Aviso** «Tu cuenta de Google Workspace para {dominio} ya está creada» al correo de contacto, solo después de
  crear el administrador (reemplaza el aviso de licencia activa para pedidos nuevos de Workspace).
- **Revisión de DNS** (`pnpm rc:workspace-setup`): TXT `google-site-verification=` y MX de Google → `active`;
  recordatorios a las 24 h y 72 h (una vez cada uno), tarea humana a los 7 días. No vemos el clic de «Verificar» en
  la consola.
- **Qué se le dice al cliente**: «ya está activo» solo cuando la configuración llega a `active` (TXT y MX
  publicados). Con el administrador creado y el DNS pendiente (`admin_created`, `awaiting_domain_verification`),
  `get_order_status` / `find_my_order` responden `customer_status` `dns_pending` (`active=false`): «Recibimos tu pago
  y ya creamos tu cuenta de Google Workspace para {dominio}. Para empezar a usarla faltan estos pasos de DNS: …»,
  solo con los registros que todavía no vemos; el correo del administrador aparece solo en `get_order_status` (misma
  conversación). El aviso de licencia activa (correo y WhatsApp) no sale mientras la configuración no termina.

## Despliegue

1. Migración: `pnpm migrate` (aplica `012_workspace_setups.sql`) con la bandera apagada.
2. El paso de contacto (`set_contact_details`, migración `011_order_contacts.sql`) guarda un correo de contacto
   fuera del dominio antes del QR: siempre en la web y en WhatsApp mientras `OT_WA_REQUIRE_CONTACT_EMAIL=true` (por
   defecto).
3. Servicio cron: `node dist/cli/rc-workspace-setup.js`, cada 15 minutos (`*/15 * * * *`).
4. `OT_RC_ADMIN_SETUP_ENABLED=true` y volver a desplegar. Para revertir, poner la bandera en `false`.

## Pendientes

- Aviso «cuenta creada» por WhatsApp cuando Meta apruebe la plantilla (no se construye ahora; hoy el aviso va solo
  por correo al correo de contacto).
- Confirmar en el próximo pedido real que cualquier estado del proveedor distinto de Active significa que el
  administrador sigue pendiente.
