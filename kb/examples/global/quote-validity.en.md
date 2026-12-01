---
doc_id: policy.quote-validity.en
kind: policy
title: Quote and charge validity (FICTITIOUS EXAMPLE)
locale: en
product_type: null
policy_key: quote-validity
source: EXAMPLE contract template v1 — Example Reseller (fictitious)
facts:
  quote_validity_is_configured_in_code: true
  expired_qr_never_reopened: true
---

> FICTITIOUS EXAMPLE for "Example Reseller".

## How a quote works

Every quote has a limited validity. The exact expiry date and time is computed by the system and
shown in the quote itself (`get_quote` tool). Agents never compute or invent an expiry.

## QR charge

A charge is issued only for a valid, accepted quote. The QR code also expires: an expired QR is
**never reopened**; paying later requires a new quote.

## Payment confirmation

A payment counts as confirmed only when the payment provider notifies the system in a verified way.
Screenshots, receipts sent by chat or customer statements do not confirm a payment. Until then the
status is "pending".
