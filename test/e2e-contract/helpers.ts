import { createLogger } from '../../src/observability/logger.js';

/** A fetch double that records requests and answers with a fixed JSON body. */
export function recordingFetch(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'content-type': typeof body === 'string' ? 'text/html' : 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { f, calls };
}

export const silentLogger = createLogger({ level: 'error', sink: () => undefined });

export const headerOf = (init: RequestInit, name: string): string | undefined =>
  (init.headers as Record<string, string> | undefined)?.[name];
