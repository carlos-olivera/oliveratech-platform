---
doc_id: policy.refunds.es
kind: policy
title: Política de reembolsos (EJEMPLO FICTICIO)
locale: es
product_type: null
policy_key: refunds
source: EXAMPLE contract template v1 — Example Reseller (ficticio)
facts:
  refund_allowed: false
  refund_exceptions_require_board: true
---

> EJEMPLO FICTICIO de "Example Reseller". No es la política de ningún negocio real.

## Regla general

Los servicios digitales vendidos por Example Reseller **no son reembolsables** una vez que el pago
fue confirmado por el proveedor de pagos, porque la activación consume licencias o saldo de terceros
que no se pueden devolver.

## Antes de pagar

Esta condición se informa al cliente **antes** de emitir el cobro, junto con la cotización. El
cliente debe aceptarla de forma explícita; el sistema guarda la versión exacta de esta política que
el cliente aceptó.

## Excepciones

Cualquier excepción (por ejemplo, un error de activación imputable a Example Reseller) la decide
únicamente una persona del directorio. Los agentes no prometen reembolsos ni plazos: abren un caso
de tipo `refund_request` y escalan.
