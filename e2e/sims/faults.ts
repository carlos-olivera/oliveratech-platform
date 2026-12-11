/**
 * Armed faults: matched by host + route + entity keys (never by time window), each consumed `times` times.
 * Keying faults on the entity (quote id, domain, rc order id) keeps scenarios isolated from each other.
 */
export interface Fault {
  id: number;
  host: string;
  route: string;
  match: Record<string, string>;
  kind: string;
  times: number;
  params: Record<string, unknown>;
}

export class Faults {
  private list: Fault[] = [];
  private next = 1;

  arm(f: Omit<Fault, 'id'>): Fault {
    const fault = { ...f, id: this.next++ };
    this.list.push(fault);
    return fault;
  }

  clear() {
    this.list = [];
  }

  /** Takes (consumes) the first armed fault for this request, if any. */
  take(host: string, route: string, keys: Record<string, string>): Fault | null {
    const f = this.list.find(
      (x) =>
        x.times > 0 &&
        x.host === host &&
        x.route === route &&
        Object.entries(x.match).every(([k, v]) => keys[k] === v),
    );
    if (!f) return null;
    f.times -= 1;
    return f;
  }

  armed(): Fault[] {
    return this.list.filter((f) => f.times > 0);
  }
}
