import { describe, expect, it } from 'vitest';
import {
  addOrderForm,
  addOrderResponse,
  adminAddResponse,
  balanceQuery,
  balanceResponse,
  detailsResponse,
  FIXTURE_ADD_ORDER,
  FIXTURE_ADD_REJECTED,
  FIXTURE_BALANCE,
  FIXTURE_DETAILS_WAITING,
} from '../../e2e/lib/contracts/rc.js';
import {
  HttpResellerProviderClient,
  parseRcAddOrder,
  parseRcBalance,
} from '../../src/adapters/reseller-provider/http-client.js';
import { recordingFetch, silentLogger } from './helpers.js';

const client = (f: typeof fetch) =>
  new HttpResellerProviderClient({
    baseUrl: 'https://rc.sandbox.test',
    authUserId: '900001',
    apiKey: 'e2esandbox-fixture-0000000000',
    region: 'gbl',
    logger: silentLogger,
    fetchImpl: f,
  });

describe('reseller provider contract (simulator ↔ platform adapter)', () => {
  it('balance: fixture matches the contract, the adapter reads it, the request carries the required parameters', async () => {
    expect(balanceResponse.safeParse(FIXTURE_BALANCE).success).toBe(true);
    expect(parseRcBalance(FIXTURE_BALANCE).availableMinor).toBe(5_000_000);
    const { f, calls } = recordingFetch(200, FIXTURE_BALANCE);
    await client(f).getBalance();
    const q = Object.fromEntries(new URL(calls[0]!.url).searchParams);
    expect(balanceQuery.safeParse(q).success).toBe(true);
  });

  it('add order: request form matches the contract (auto-renew=false, NoInvoice); success and rejection parse', async () => {
    expect(addOrderResponse.safeParse(FIXTURE_ADD_ORDER).success).toBe(true);
    const ok = parseRcAddOrder(FIXTURE_ADD_ORDER);
    expect(ok.ok && ok.rcOrderId).toBe('70000001');
    expect(parseRcAddOrder(FIXTURE_ADD_REJECTED)).toEqual({ ok: false, reason: 'rc_rejected' });
    const { f, calls } = recordingFetch(200, FIXTURE_ADD_ORDER);
    await client(f).addWorkspaceOrder({
      orderId: 'ord_x',
      domain: 'ejemplo-e2e.test',
      seats: 1,
      months: 12,
      planId: '9001',
      customerId: '900002',
    });
    const form = Object.fromEntries(new URLSearchParams(String(calls[0]!.init.body)));
    expect(addOrderForm.safeParse(form).success).toBe(true);
    expect(calls[0]!.url).toBe('https://rc.sandbox.test/api/gapps/gbl/add.json');
  });

  it('admin add and order details (provisional, D2): simulator fixtures match their contract', () => {
    expect(adminAddResponse.safeParse({ status: 'success' }).success).toBe(true);
    expect(adminAddResponse.safeParse({ status: 'ERROR', message: 'x' }).success).toBe(true);
    expect(detailsResponse.safeParse(FIXTURE_DETAILS_WAITING).success).toBe(true);
  });
});
