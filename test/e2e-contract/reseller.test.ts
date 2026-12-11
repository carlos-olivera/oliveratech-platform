import { describe, expect, it } from 'vitest';
import {
  addOrderForm,
  addOrderResponse,
  adminAddForm,
  adminAddResponse,
  balanceQuery,
  balanceResponse,
  detailsQuery,
  detailsResponse,
  FIXTURE_ADD_ORDER,
  FIXTURE_ADD_REJECTED,
  FIXTURE_ADMIN_REJECTED,
  FIXTURE_ADMIN_TEMPORARY,
  FIXTURE_BALANCE,
  FIXTURE_DETAILS_ACTIVE,
  FIXTURE_DETAILS_WAITING,
} from '../../e2e/lib/contracts/rc.js';
import {
  HttpResellerProviderClient,
  parseRcAddOrder,
  parseRcAdminAdd,
  parseRcBalance,
  parseRcOrderDetails,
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

  it('admin add: the adapter form matches the contract; success, rejection, temporary refusal and 5xx classify as the simulator intends', async () => {
    const { f, calls } = recordingFetch(200, { status: 'success' });
    const r = await client(f).addWorkspaceAdmin({
      orderId: 'ord_x',
      rcOrderId: '70000001',
      email: 'admin@ejemplo-e2e.test',
      firstName: 'Ana',
      lastName: 'Pérez Prueba',
      alternateEmail: 'contacto@example.com',
      customerName: 'Cliente Prueba E2E',
      company: 'Cliente Prueba E2E',
      zip: '0000',
    });
    expect(r).toEqual({ ok: true });
    expect(calls[0]!.url).toBe('https://rc.sandbox.test/api/gapps/gbl/admin/add.json');
    expect(calls[0]!.init.method).toBe('POST');
    const form = Object.fromEntries(new URLSearchParams(String(calls[0]!.init.body)));
    expect(adminAddForm.safeParse(form).success).toBe(true);
    for (const body of [{ status: 'success' }, FIXTURE_ADMIN_REJECTED, FIXTURE_ADMIN_TEMPORARY])
      expect(adminAddResponse.safeParse(body).success).toBe(true);
    expect(parseRcAdminAdd(200, FIXTURE_ADMIN_REJECTED)).toMatchObject({ ok: false, kind: 'permanent' });
    expect(parseRcAdminAdd(200, FIXTURE_ADMIN_TEMPORARY)).toMatchObject({ ok: false, kind: 'transient' });
    expect(
      parseRcAdminAdd(503, { status: 'ERROR', message: 'Service temporarily unavailable, try again later' }),
    ).toMatchObject({
      ok: false,
      kind: 'transient',
    });
  });

  it('order details: the adapter query matches the contract; WAITING_FOR_ADMIN_DETAILS waits, Active does not, an ERROR body is unavailable', async () => {
    const { f, calls } = recordingFetch(200, FIXTURE_DETAILS_WAITING);
    const d = await client(f).getWorkspaceOrderDetails('70000001');
    expect(d).toMatchObject({ ok: true, waitingForAdmin: true, currentStatus: 'InActive' });
    const u = new URL(calls[0]!.url);
    expect(u.pathname).toBe('/api/gapps/gbl/details.json');
    expect(detailsQuery.safeParse(Object.fromEntries(u.searchParams)).success).toBe(true);
    for (const body of [FIXTURE_DETAILS_WAITING, FIXTURE_DETAILS_ACTIVE])
      expect(detailsResponse.safeParse(body).success).toBe(true);
    expect(parseRcOrderDetails(FIXTURE_DETAILS_ACTIVE)).toMatchObject({ ok: true, waitingForAdmin: false });
    expect(parseRcOrderDetails({ status: 'ERROR', message: 'Unable to fetch order details' }).ok).toBe(false);
    const down = recordingFetch(503, { status: 'ERROR', message: 'Service unavailable' });
    expect(await client(down.f).getWorkspaceOrderDetails('70000001')).toEqual({
      ok: false,
      reason: 'http_503',
    });
  });
});
