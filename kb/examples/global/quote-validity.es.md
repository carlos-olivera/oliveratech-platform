---
doc_id: policy.quote-validity.es
kind: policy
title: Vigencia de cotizaciones y cobros (EJEMPLO FICTICIO)
locale: es
product_type: null
policy_key: quote-validity
source: EXAMPLE contract template v1 — Example Reseller (ficticio)
facts:
  quote_validity_is_configured_in_code: true
  expired_qr_never_reopened: true
---

> EJEMPLO FICTICIO de "Example Reseller".

## Cómo funciona una cotización

Cada cotización tiene una vigencia limitada. La fecha y hora exacta de vencimiento la calcula el
sistema y aparece en la propia cotización (herramienta `get_quote`). Los agentes nunca calculan ni
inventan una fecha de vencimiento.

## Cobro con QR

El cobro se emite solo para una cotización vigente y aceptada. El código QR también vence: un QR
vencido **no se reabre**; para pagar después hace falta una cotización nueva.

## Confirmación del pago

El pago se considera confirmado únicamente cuando el proveedor de pagos lo notifica al sistema de
forma verificada. Capturas de pantalla, comprobantes enviados por chat o afirmaciones del cliente no
confirman un pago. Mientras tanto, el estado es "pendiente".
