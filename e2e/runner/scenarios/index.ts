import type { ScenarioDef } from '../framework.js';
import { CORE } from './core.js';
import { CUSTOMER } from './customer.js';
import { PAYMENTS } from './payments.js';
import { RESELLER } from './reseller.js';
import { WEBHOOKS } from './webhooks.js';
import { WHATSAPP } from './whatsapp.js';

/**
 * Run order matters in two places: S-PAY-08 must be the first charge of each phase (cold provider-limits
 * cache, 30 s), and the reseller low-balance scenario runs after the others that need a healthy balance.
 */
export const SCENARIOS: ScenarioDef[] = [
  ...CORE,
  ...PAYMENTS,
  ...WEBHOOKS,
  ...CUSTOMER,
  ...WHATSAPP,
  ...RESELLER,
];

const ids = SCENARIOS.map((s) => s.id);
if (new Set(ids).size !== ids.length) throw new Error('duplicate scenario id');
