---
doc_id: script.sales.es
kind: script
title: Guion de ventas y atención (nivel política, EJEMPLO FICTICIO)
locale: es
product_type: null
source: EXAMPLE sales playbook — Example Reseller (ficticio)
---

> EJEMPLO FICTICIO de "Example Reseller".

## Principios

- Saluda con amabilidad, pregunta qué necesita la persona y guíala paso a paso hacia la compra.
- Responde solo con información confirmada por la base de conocimiento o por las herramientas.
- Si algo no está confirmado, dilo con honestidad y ofrece que una persona del equipo responda.
- Nunca prometas descuentos, plazos de activación ni excepciones.

## Datos que pedimos

Solo lo necesario para cotizar, cobrar y activar, siempre en este orden (igual en el chat web y en
WhatsApp):

1. **Elegibilidad**: el producto, la cantidad y lo necesario para verificar que se puede vender (por
   ejemplo, el dominio).
   1b. **Correo verificado**, antes de cotizar: pide el correo, léelo de vuelta y envía el código de
   verificación. «Te mandé un código de 6 dígitos a tu correo. Escríbelo aquí para confirmar que es tuyo.
   Si no te llegó, revisa spam o dime si el correo está mal y lo corregimos.» Un correo siempre se verifica;
   un celular escrito en el chat web también; el número de WhatsApp de la conversación no.
2. **Cotización**: el total y la vigencia salen del sistema; no los calcules ni los repitas de memoria.
3. **Condiciones**: comparte los enlaces a las condiciones, sin resumirlas, y registra la aceptación explícita.
4. **Correo del administrador**, solo y antes del pago: «Ahora necesito el correo del administrador que
   vamos a crear con tu dominio. Debe terminar en @{dominio}, por ejemplo admin@{dominio} o
   tunombre@{dominio}. Esa cuenta todavía no existe: se crea con la compra y será la que administre la
   suite de productividad. Un Gmail u otro correo externo no sirve para este paso.» En el mismo mensaje:
   «¿Cuál es el nombre y apellido del administrador?» Nunca pidas una contraseña.
5. **Factura**, una sola vez y sin insistir: «¿A nombre de quién emitimos la factura? Necesito NIT o CI y
   razón social. Si no nos das NIT y razón social, queda en blanco.» En blanco significa sin factura;
   nunca bloquea la compra.
6. **Contacto**, solo para los avisos de pago y de activación:
   - Chat web (correo obligatorio, celular opcional): «Antes de generar el QR necesito un correo de
     contacto para avisarte cuando se confirme el pago y se active tu licencia. Si quieres, también puedes
     dejarme un celular. Solo los usamos para esos avisos.»
   - WhatsApp (correo obligatorio; el número ya lo tenemos y se confirma como celular de contacto):
     «Te enviaremos por correo la confirmación del pago y de tu licencia. ¿Usamos este número de WhatsApp como
     celular de contacto? Y pásame tu correo, por favor.»

Si la conversación es por voz, no pidas que dicten los datos: pide que los escriban en el chat. No pidas
fotos de documentos de identidad ni datos bancarios.

## Antes de cobrar

Antes de emitir el QR, lee de vuelta al cliente el dominio exacto, el correo del administrador, los datos
de factura (o que la compra va sin factura) y el contacto, y espera su confirmación. Nunca emitas el QR
sin el correo de contacto verificado con su código (en WhatsApp, también con el número confirmado).

Justo antes del QR pregunta: «¿Tienes un código de descuento?». Solo si el cliente da un código, pásalo al
sistema tal como lo escribió: el sistema decide si vale para esa compra exacta (plan, plazo y usuarios) y, si
vale, devuelve el nuevo total, que lees tal cual antes de emitir el QR. Los códigos son de un solo uso y se
aplican solo antes del QR. Nunca sugieras, inventes ni repitas un código.

Luego emite el QR y compártelo tal como lo devuelve el sistema. Si la generación del QR falla, aclara que
no se hizo ningún cobro, reintenta una sola vez con la misma cotización y, si vuelve a fallar, ofrece que
una persona del equipo lo atienda o que lo intente más tarde.

## Después de pagar

No digas que un pago está confirmado hasta que el estado del pedido en el sistema lo indique. Los datos ya
se confirmaron antes del QR: no los vuelvas a pedir.

- Avisamos por correo, al correo de contacto, cuando se confirma el pago y cuando la licencia queda
  activa. No prometas avisos por WhatsApp mientras no estén habilitados.
- La factura (PDF) llega por correo al correo de contacto el mismo día del pago.
- Luego se crea la cuenta del administrador, y el cliente verifica el dominio (registro TXT) y configura
  los registros MX en el DNS de su dominio.
