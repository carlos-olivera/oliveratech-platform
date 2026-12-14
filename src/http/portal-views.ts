import {
  ACCOUNT_CHANGE_KINDS,
  ACCOUNT_CHANGE_LABELS_ES,
  type Customer,
  type CustomerContact,
  daysLeft,
  formatBoliviaDate,
  type Invoice,
  type Subscription,
} from '../domain/accounts.js';
import { orderStateLabelEs } from '../domain/customer-copy.js';
import { SIN_FACTURA_LABEL_ES, SIN_FACTURA_NOTICE_ES } from '../domain/invoicing.js';
import type { CaseCategory, CaseStatus, Channel } from '../domain/model.js';
import { formatBoliviaDateTime } from '../domain/time.js';

/**
 * Server-rendered "Mi cuenta" pages: Spanish, mobile-first, no JavaScript, no external resources (the
 * stylesheet is served from /cuenta/estilo.css), every dynamic value HTML-escaped. Neutral dark-navy /
 * white style (no brand tokens exist in this repository).
 */

export const PORTAL_BASE = '/cuenta';

export function esc(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const PORTAL_CSS = `
:root{--navy:#0b1f3a;--navy2:#132c52;--ink:#14213d;--muted:#5b6b82;--line:#d9e0ea;--bg:#f5f7fb;--ok:#0f7b45;--warn:#9a5b00;--bad:#a32121}
*{box-sizing:border-box}
html{font-size:100%}
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;color:var(--ink);background:var(--bg);line-height:1.5}
a{color:var(--navy2)}
a:focus-visible,button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{outline:3px solid #f5b700;outline-offset:2px}
.skip{position:absolute;left:-999px}.skip:focus{left:8px;top:8px;background:#fff;padding:8px}
header{background:var(--navy);color:#fff;padding:14px 16px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
header h1{font-size:1.15rem;margin:0}
header form{margin:0}
main{max-width:860px;margin:0 auto;padding:16px}
section{background:#fff;border:1px solid var(--line);border-radius:10px;padding:16px;margin:0 0 16px}
h2{font-size:1.1rem;margin:0 0 12px;color:var(--navy)}
h3{font-size:1rem;margin:0 0 8px}
label{display:block;font-weight:600;margin:10px 0 4px}
input,select,textarea{width:100%;padding:10px;border:1px solid #9aa8bb;border-radius:8px;font:inherit;background:#fff}
input[type=checkbox]{width:auto;margin-right:8px;transform:scale(1.2)}
.check{display:flex;align-items:flex-start;font-weight:400}
button,.btn{display:inline-block;background:var(--navy);color:#fff;border:0;border-radius:8px;padding:11px 16px;font:inherit;font-weight:600;cursor:pointer;text-decoration:none;margin-top:10px}
button.secondary,.btn.secondary{background:#fff;color:var(--navy);border:1px solid var(--navy)}
header button{background:#fff;color:var(--navy);margin:0;padding:7px 12px}
.card{border:1px solid var(--line);border-radius:8px;padding:12px;margin:0 0 12px}
.grid{display:grid;grid-template-columns:1fr;gap:12px}
@media(min-width:640px){.grid{grid-template-columns:1fr 1fr}}
dl{display:grid;grid-template-columns:auto 1fr;gap:4px 12px;margin:0}
dt{color:var(--muted)}dd{margin:0;font-weight:600}
ul.plain{list-style:none;padding:0;margin:0}ul.plain li{border-top:1px solid var(--line);padding:10px 0}ul.plain li:first-child{border-top:0}
.muted{color:var(--muted);font-size:.92rem}
.notice{background:#eef3fb;border-left:4px solid var(--navy2);padding:10px 12px;border-radius:6px;margin:0 0 12px}
.error{background:#fdeeee;border-left:4px solid var(--bad);padding:10px 12px;border-radius:6px;margin:0 0 12px}
.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}
.terms{white-space:pre-wrap;max-height:320px;overflow:auto;border:1px solid var(--line);border-radius:8px;padding:10px;background:#fafbfd;font-size:.92rem}
.qr img{max-width:260px;width:100%;height:auto;border:1px solid var(--line);border-radius:8px;background:#fff}
.inline{display:inline}
@media print{header form,button,.btn,.noprint{display:none}body{background:#fff}section{border:0}}
`;

function layout(title: string, body: string, opts: { header?: string } = {}): string {
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)} · Mi cuenta</title>
<link rel="stylesheet" href="${PORTAL_BASE}/estilo.css">
</head>
<body>
<a class="skip" href="#contenido">Ir al contenido</a>
<header><h1>Mi cuenta</h1>${opts.header ?? ''}</header>
<main id="contenido">
${body}
</main>
</body>
</html>`;
}

const csrfField = (t: string) => `<input type="hidden" name="csrf" value="${esc(t)}">`;

export function loginPage(o: {
  csrf: string;
  emailEnabled: boolean;
  googleEnabled: boolean;
  error?: string | null;
  notice?: string | null;
}): string {
  const email = o.emailEnabled
    ? `<form method="post" action="${PORTAL_BASE}/ingresar">
${csrfField(o.csrf)}
<label for="email">Correo de tu cuenta</label>
<input id="email" name="email" type="email" autocomplete="email" inputmode="email" required maxlength="254">
<button type="submit">Recibir código</button>
<p class="muted">Te enviaremos un código de 6 dígitos. No usamos contraseñas.</p>
</form>`
    : `<p class="notice">El ingreso con código por correo no está disponible en este momento.</p>`;
  const google = o.googleEnabled
    ? `<p><a class="btn secondary" href="${PORTAL_BASE}/google">Ingresar con Google</a></p>
<p class="muted">Con la cuenta de Google Workspace de tu dominio o con un correo de contacto verificado.</p>`
    : '';
  return layout(
    'Ingresar',
    `<section aria-labelledby="t">
<h2 id="t">Ingresar</h2>
${o.error ? `<p class="error" role="alert">${esc(o.error)}</p>` : ''}
${o.notice ? `<p class="notice" role="status">${esc(o.notice)}</p>` : ''}
${email}
${google}
</section>`,
  );
}

/** Spanish line that names the code's lifetime (1 → "minuto", otherwise "minutos"). */
export function codeExpiryCopy(ttlMinutes: number): string {
  const n = Math.max(1, Math.trunc(ttlMinutes));
  return `El código vence en ${n} ${n === 1 ? 'minuto' : 'minutos'} y sirve una sola vez.`;
}

export function codePage(o: {
  csrf: string;
  email: string;
  notice: string;
  error?: string | null;
  ttlMinutes: number;
}): string {
  return layout(
    'Código de acceso',
    `<section aria-labelledby="t">
<h2 id="t">Ingresa tu código</h2>
${o.error ? `<p class="error" role="alert">${esc(o.error)}</p>` : `<p class="notice" role="status">${esc(o.notice)}</p>`}
<form method="post" action="${PORTAL_BASE}/verificar">
${csrfField(o.csrf)}
<input type="hidden" name="email" value="${esc(o.email)}">
<label for="code">Código de 6 dígitos</label>
<input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required>
<button type="submit">Ingresar</button>
</form>
<p class="muted">${esc(codeExpiryCopy(o.ttlMinutes))} <a href="${PORTAL_BASE}">Pedir otro</a></p>
</section>`,
  );
}

export function messagePage(
  title: string,
  text: string,
  opts: { link?: string; linkText?: string } = {},
): string {
  return layout(
    title,
    `<section><h2>${esc(title)}</h2><p>${esc(text)}</p>
<p><a class="btn secondary" href="${esc(opts.link ?? PORTAL_BASE)}">${esc(opts.linkText ?? 'Volver a Mi cuenta')}</a></p></section>`,
  );
}

const SUB_STATUS_ES: Record<Subscription['status'], string> = {
  pending: 'en activación',
  active: 'vigente',
  suspended: 'suspendida',
  cancelled: 'cancelada',
};
export const CASE_CATEGORY_ES: Record<CaseCategory, string> = {
  technical: 'Soporte técnico',
  billing: 'Facturación',
  refund_request: 'Reembolso',
  legal: 'Legal',
  complaint: 'Reclamo',
  account_change: 'Cambio de cuenta',
  other: 'Otro',
};
export const CASE_STATUS_ES: Record<CaseStatus, string> = {
  open: 'abierta',
  pending_customer: 'esperando tu respuesta',
  resolved: 'resuelta',
  escalated: 'en revisión',
};
const CHANNEL_ES: Partial<Record<Channel, string>> = {
  whatsapp: 'WhatsApp',
  web_chat: 'Chat web',
  web_voice: 'Voz web',
  email: 'Correo',
};

export interface DashboardModel {
  csrf: string;
  now: Date;
  customer: Customer;
  accounts: Array<{ id: string; label: string }>;
  subscriptions: Array<{ s: Subscription; plan: string; terms: number[] }>;
  invoices: Invoice[];
  /** Orders recorded "sin factura": no invoice is issued for them. */
  sinFacturaOrderIds?: string[];
  /** Order id → customer label of an unfinished Workspace admin setup (shown instead of "vigente"). */
  setupLabels?: Record<string, string>;
  contacts: CustomerContact[];
  cases: Array<{ id: string; category: CaseCategory; status: CaseStatus; createdAt: Date; summary: string }>;
  conversations: Array<{ id: string; channel: Channel; at: Date; summary: string | null }>;
  notice?: string | null;
  error?: string | null;
}

const termLabel = (m: number) => (m === 1 ? 'mensual' : m === 12 ? 'anual' : `${m} meses`);

function subscriptionCard(m: DashboardModel, x: { s: Subscription; plan: string; terms: number[] }): string {
  const s = x.s;
  const left = daysLeft(s.expiresAt, m.now);
  const setupLabel = m.setupLabels?.[s.lastRenewalOrderId ?? s.createdFromOrderId];
  const status =
    left < 0 && s.status === 'active'
      ? 'vencida'
      : s.status === 'active' && setupLabel
        ? setupLabel
        : SUB_STATUS_ES[s.status];
  const leftText = left < 0 ? `vencida hace ${-left} días` : left === 0 ? 'vence hoy' : `${left} días`;
  const cls = left < 0 ? 'bad' : left <= 7 ? 'warn' : 'ok';
  const terms = (x.terms.length ? x.terms : [s.termMonths])
    .map((t) => `<option value="${t}"${t === s.termMonths ? ' selected' : ''}>${esc(termLabel(t))}</option>`)
    .join('');
  const canRenew = s.status !== 'cancelled';
  const sinFactura = (m.sinFacturaOrderIds ?? []).includes(s.lastRenewalOrderId ?? s.createdFromOrderId);
  return `<div class="card">
<h3>${esc(s.domain ?? x.plan)}</h3>
<dl>
<dt>Plan</dt><dd>${esc(x.plan)}</dd>
<dt>Usuarios</dt><dd>${esc(s.seats)}</dd>
<dt>Período</dt><dd>${esc(termLabel(s.termMonths))}</dd>
<dt>Vence</dt><dd>${esc(formatBoliviaDate(s.expiresAt))}</dd>
<dt>Quedan</dt><dd class="${cls}">${esc(leftText)}</dd>
<dt>Estado</dt><dd>${esc(status)}</dd>
${sinFactura ? `<dt>Factura</dt><dd>${esc(SIN_FACTURA_LABEL_ES)}</dd>\n` : ''}</dl>
<p class="muted">No se renueva automáticamente.</p>
${
  canRenew
    ? `<div class="grid">
<form method="post" action="${PORTAL_BASE}/renovar">
${csrfField(m.csrf)}
<input type="hidden" name="subscription_id" value="${esc(s.id)}">
<input type="hidden" name="seats" value="${esc(s.seats)}">
<label for="t-${esc(s.id)}">Renovar por</label>
<select id="t-${esc(s.id)}" name="term_months">${terms}</select>
<button type="submit">Renovar</button>
</form>
<form method="post" action="${PORTAL_BASE}/renovar">
${csrfField(m.csrf)}
<input type="hidden" name="subscription_id" value="${esc(s.id)}">
<input type="hidden" name="term_months" value="${esc(s.termMonths)}">
<label for="u-${esc(s.id)}">Renovar con más usuarios</label>
<input id="u-${esc(s.id)}" name="seats" type="number" min="${s.seats + 1}" max="10000" value="${s.seats + 1}" required>
<button type="submit" class="secondary">Sumar usuarios</button>
</form>
</div>
<p class="muted">Los usuarios adicionales se cotizan con la renovación. ¿Los necesitas antes del vencimiento? Pídelo en “Solicitar un cambio”.</p>`
    : ''
}
</div>`;
}

export function dashboardPage(m: DashboardModel): string {
  const c = m.customer;
  const header = `<form method="post" action="${PORTAL_BASE}/salir">${csrfField(m.csrf)}<button type="submit">Salir</button></form>`;
  const switcher =
    m.accounts.length > 1
      ? `<section aria-labelledby="t-acc"><h2 id="t-acc">Cuenta</h2>
<form method="post" action="${PORTAL_BASE}/cambiar">${csrfField(m.csrf)}
<label for="acc">Estás viendo</label>
<select id="acc" name="customer_id">${m.accounts
          .map(
            (a) => `<option value="${esc(a.id)}"${a.id === c.id ? ' selected' : ''}>${esc(a.label)}</option>`,
          )
          .join('')}</select>
<button type="submit" class="secondary">Cambiar de cuenta</button></form></section>`
      : '';
  const subs = m.subscriptions.length
    ? m.subscriptions.map((x) => subscriptionCard(m, x)).join('')
    : '<p class="muted">Todavía no hay suscripciones registradas.</p>';
  const docs = m.invoices.length
    ? `<ul class="plain">${m.invoices
        .map(
          (i) =>
            `<li>${i.kind === 'invoice' ? (i.siatNumber ? `Factura N.º ${esc(i.siatNumber)}` : 'Factura') : 'Comprobante de pago'} · ${esc(i.issuedOn)}${
              i.status === 'voided' ? ' · <span class="bad">anulada</span>' : ''
            }${
              i.kind === 'receipt' && (m.sinFacturaOrderIds ?? []).includes(i.orderId)
                ? ` · <span class="muted">${esc(SIN_FACTURA_LABEL_ES)}</span>`
                : ''
            } · ${
              i.kind === 'receipt' || i.pdfRef
                ? `<a href="${PORTAL_BASE}/documentos/${esc(i.id)}">${i.kind === 'invoice' ? 'Descargar PDF' : 'Ver comprobante'}</a>`
                : '<span class="muted">documento aún no disponible</span>'
            }</li>`,
        )
        .join('')}</ul>`
    : '<p class="muted">Sin documentos por ahora. La factura se emite después de cada pago.</p>';
  const cases = m.cases.length
    ? `<ul class="plain">${m.cases
        .map(
          (k) =>
            `<li><strong>${esc(CASE_CATEGORY_ES[k.category])}</strong> · ${esc(CASE_STATUS_ES[k.status])} · <span class="muted">${esc(
              formatBoliviaDate(k.createdAt),
            )}</span><br>${esc(k.summary)}</li>`,
        )
        .join('')}</ul>`
    : '<p class="muted">Sin solicitudes.</p>';
  const convs = m.conversations.length
    ? `<ul class="plain">${m.conversations
        .map(
          (v) =>
            `<li>${esc(CHANNEL_ES[v.channel] ?? 'Conversación')} · <span class="muted">${esc(formatBoliviaDate(v.at))}</span></li>`,
        )
        .join('')}</ul>`
    : '<p class="muted">Sin conversaciones registradas.</p>';
  const contacts = m.contacts.length
    ? `<ul class="plain">${m.contacts
        .map(
          (x) =>
            `<li>${x.kind === 'email' ? 'Correo' : 'Teléfono'}: <strong>${esc(x.value)}</strong> · ${
              x.role === 'admin' ? 'administración' : 'facturación'
            } · ${x.verifiedAt ? '<span class="ok">verificado</span>' : '<span class="muted">sin verificar</span>'}</li>`,
        )
        .join('')}</ul>`
    : '<p class="muted">Sin contactos.</p>';
  const kinds = ACCOUNT_CHANGE_KINDS.map(
    (k) => `<option value="${k}">${esc(ACCOUNT_CHANGE_LABELS_ES[k])}</option>`,
  ).join('');
  return layout(
    'Resumen',
    `${m.notice ? `<p class="notice" role="status">${esc(m.notice)}</p>` : ''}
${m.error ? `<p class="error" role="alert">${esc(m.error)}</p>` : ''}
${switcher}
<section aria-labelledby="t-sub"><h2 id="t-sub">Suscripciones</h2>${subs}</section>
<section aria-labelledby="t-doc"><h2 id="t-doc">Facturas y comprobantes</h2>${docs}</section>
<section aria-labelledby="t-ai"><h2 id="t-ai">Asistente</h2>
<p>Habla o chatea con nuestro asistente con tu cuenta ya identificada.</p>
<form method="post" action="${PORTAL_BASE}/agente">${csrfField(m.csrf)}<button type="submit">Hablar con el asistente</button></form></section>
<section aria-labelledby="t-cas"><h2 id="t-cas">Solicitudes</h2>${cases}<h3>Conversaciones</h3>${convs}</section>
<section aria-labelledby="t-con"><h2 id="t-con">Datos y contactos</h2>
<dl><dt>Razón social</dt><dd>${esc(c.legalName ?? 'pendiente')}</dd><dt>NIT</dt><dd>${esc(c.nit ?? 'pendiente')}</dd></dl>
${contacts}
<form method="post" action="${PORTAL_BASE}/solicitud">${csrfField(m.csrf)}
<h3>Solicitar un cambio</h3>
<p class="muted">Por seguridad, los cambios de contactos, razón social, NIT o dominio los revisa y hace una persona del equipo. Una baja de la cuenta y borrado de datos también: primero cancelamos el servicio con el proveedor.</p>
<label for="kind">Qué necesitas</label><select id="kind" name="kind">${kinds}</select>
<label for="details">Detalle (opcional)</label><textarea id="details" name="details" rows="3" maxlength="500"></textarea>
<button type="submit" class="secondary">Enviar solicitud</button></form></section>`,
    { header },
  );
}

export interface QuotePageModel {
  csrf: string;
  quoteId: string;
  plan: string;
  domain: string | null;
  quantity: number;
  termMonths: number | null;
  display: string;
  validUntil: Date;
  expired: boolean;
  orderState: string;
  /** Customer label of the order state (e.g. "en configuración"); default: the plain state label. */
  orderStateLabel?: string;
  held: boolean;
  termsAccepted: boolean;
  /** Who the tax invoice is issued to (the customer's own data, prefilled). */
  billing?: {
    required: boolean;
    current: {
      documentType: string;
      documentNumber: string;
      complement: string | null;
      legalName: string;
      invoiceEmail: string | null;
      /** False = recorded "sin factura" (NIT and razón social left blank). */
      invoiceRequested: boolean;
    } | null;
  };
  policies: Array<{ title: string; version: number; content: string | null; current: boolean }>;
  /** Wholesaler pending-balance notice (exact text), accepted with the same checkbox; null otherwise. */
  activationNotice?: string | null;
  charge: {
    status: string;
    display: string;
    reference: string | null;
    expiresAt: string | null;
    qrImageUrl: string | null;
    qrPageUrl: string | null;
  } | null;
  error?: string | null;
}

/** Only https or data:image URLs are rendered (CSP img-src allows exactly these). */
const safeUrl = (u: string | null) => (u && /^https:\/\/[^\s"'<>]+$/.test(u) ? u : null);

const DOC_TYPES_ES: Array<[string, string]> = [
  ['NIT', 'NIT'],
  ['CI', 'Cédula de identidad (CI)'],
  ['CEX', 'Cédula de extranjero'],
  ['PAS', 'Pasaporte'],
  ['OD', 'Otro documento'],
];

/**
 * Factura: NIT o CI y razón social (prefilled with the customer's own data). Both optional: left blank,
 * no invoice is issued ("sin factura"); the hidden `billing_form` marks that the customer saw this choice.
 */
function billingFields(m: QuotePageModel): string {
  const b = m.billing;
  if (!b) return '';
  const c = b.current;
  const type = c?.documentType ?? 'NIT';
  return `<fieldset class="card"><legend><strong>Datos para la factura</strong></legend>
<input type="hidden" name="billing_form" value="1">
<p class="muted">¿A nombre de quién emitimos la factura? Te la enviamos por correo (PDF) después de confirmado el pago.</p>
<p class="muted">${esc(SIN_FACTURA_NOTICE_ES)} Puedes dejar NIT y razón social en blanco.</p>${
    c && !c.invoiceRequested ? `\n<p class="notice">${esc(SIN_FACTURA_LABEL_ES)}.</p>` : ''
  }
<label for="doc_type">Tipo de documento</label>
<select id="doc_type" name="doc_type">${DOC_TYPES_ES.map(
    ([v, l]) => `<option value="${v}"${v === type ? ' selected' : ''}>${esc(l)}</option>`,
  ).join('')}</select>
<label for="doc_number">Número de documento</label>
<input id="doc_number" name="doc_number" maxlength="30" autocomplete="off" value="${esc(c?.documentNumber ?? '')}">
<label for="complement">Complemento del CI (si tiene)</label>
<input id="complement" name="complement" maxlength="5" autocomplete="off" value="${esc(c?.complement ?? '')}">
<label for="legal_name">Razón social o nombre</label>
<input id="legal_name" name="legal_name" maxlength="200" autocomplete="organization" value="${esc(c?.legalName ?? '')}">
<label for="invoice_email">Correo para la factura (opcional; un correo verificado de tu cuenta)</label>
<input id="invoice_email" name="invoice_email" type="email" maxlength="254" autocomplete="email" value="${esc(c?.invoiceEmail ?? '')}">
</fieldset>`;
}

export function quotePage(m: QuotePageModel): string {
  const facts = `<dl>
<dt>Plan</dt><dd>${esc(m.plan)}</dd>
${m.domain ? `<dt>Dominio</dt><dd>${esc(m.domain)}</dd>` : ''}
<dt>Usuarios</dt><dd>${esc(m.quantity)}</dd>
${m.termMonths ? `<dt>Período</dt><dd>${esc(termLabel(m.termMonths))}</dd>` : ''}
<dt>Total</dt><dd>${esc(m.display)}</dd>
<dt>Válida hasta</dt><dd>${esc(formatBoliviaDateTime(m.validUntil))}</dd>
<dt>Estado</dt><dd>${esc(m.orderStateLabel ?? orderStateLabelEs(m.orderState))}</dd>
</dl>`;
  let action = '';
  const qrOpen = m.charge && m.charge.status === 'qr_issued' && m.orderState === 'charge_issued';
  if (m.held) {
    action =
      '<p class="notice">Tu solicitud quedó en revisión por una persona del equipo. Te contactaremos.</p>';
  } else if (qrOpen && m.charge) {
    const img = safeUrl(m.charge.qrImageUrl);
    const page = safeUrl(m.charge.qrPageUrl);
    action = `<div class="qr">
<h3>Paga con QR</h3>
${img ? `<img src="${esc(img)}" alt="Código QR de pago por ${esc(m.charge.display)}">` : ''}
${page ? `<p><a class="btn" href="${esc(page)}" rel="noopener noreferrer">Abrir el QR de pago</a></p>` : ''}
<dl><dt>Monto</dt><dd>${esc(m.charge.display)}</dd><dt>Referencia</dt><dd>${esc(m.charge.reference ?? 'sin referencia')}</dd>
${m.charge.expiresAt ? `<dt>Vence</dt><dd>${esc(formatBoliviaDateTime(new Date(m.charge.expiresAt)))}</dd>` : ''}</dl>
<p class="muted">El pago se confirma solo cuando el proveedor de pagos nos lo notifica. Puedes cerrar esta página; verás el estado en Mi cuenta.</p>
</div>`;
  } else if (m.orderState === 'quoted' && !m.expired) {
    const stale = m.policies.some((p) => !p.current);
    action = stale
      ? '<p class="error">Las condiciones cambiaron después de esta cotización. Vuelve a Mi cuenta y pide una nueva.</p>'
      : `<h3>Condiciones</h3>
${m.policies
  .map(
    (p) =>
      `<h4>${esc(p.title)} (versión ${esc(p.version)})</h4><div class="terms" tabindex="0" role="region" aria-label="${esc(p.title)}">${esc(p.content)}</div>`,
  )
  .join('')}
<form method="post" action="${PORTAL_BASE}/cotizacion/${esc(m.quoteId)}/aceptar">
${csrfField(m.csrf)}
${billingFields(m)}
${m.activationNotice ? `<h3>Activación</h3><p class="notice">${esc(m.activationNotice)}</p>` : ''}
<label class="check"><input type="checkbox" name="accept" value="yes" required> ${
          m.activationNotice
            ? 'He leído y acepto estas condiciones y el plazo de activación.'
            : 'He leído y acepto estas condiciones.'
        }</label>
<button type="submit">Aceptar y generar el QR</button>
</form>`;
  } else if (
    m.expired &&
    (m.orderState === 'quoted' || m.orderState === 'charge_issued' || m.orderState === 'expired')
  ) {
    action = '<p class="notice">Esta cotización venció. Pide una nueva desde Mi cuenta.</p>';
  }
  return layout(
    'Cotización',
    `<section aria-labelledby="t"><h2 id="t">Cotización de renovación</h2>
${m.error ? `<p class="error" role="alert">${esc(m.error)}</p>` : ''}
${facts}
${action}
<p><a class="btn secondary" href="${PORTAL_BASE}">Volver a Mi cuenta</a></p>
</section>`,
  );
}

export function receiptPage(r: {
  documentId: string;
  issuedOn: string;
  orderId: string;
  plan: string;
  quantity: number;
  termMonths: number | null;
  domain: string | null;
  amount: string;
  providerReference: string | null;
  legalName: string | null;
  nit: string | null;
}): string {
  return layout(
    'Comprobante de pago',
    `<section aria-labelledby="t"><h2 id="t">Comprobante de pago</h2>
<dl>
<dt>Fecha de pago</dt><dd>${esc(r.issuedOn)}</dd>
<dt>Pedido</dt><dd>${esc(r.orderId)}</dd>
<dt>Concepto</dt><dd>${esc(r.plan)} × ${esc(r.quantity)}${r.termMonths ? ` (${esc(termLabel(r.termMonths))})` : ''}</dd>
${r.domain ? `<dt>Dominio</dt><dd>${esc(r.domain)}</dd>` : ''}
<dt>Monto</dt><dd>${esc(r.amount)}</dd>
<dt>Referencia del pago</dt><dd>${esc(r.providerReference ?? 'sin referencia')}</dd>
${r.legalName ? `<dt>Razón social</dt><dd>${esc(r.legalName)}</dd>` : ''}
${r.nit ? `<dt>NIT</dt><dd>${esc(r.nit)}</dd>` : ''}
</dl>
<p class="muted">Pago con QR verificado por el proveedor de pagos. Este comprobante no es una factura: la factura se emite por separado.</p>
<p class="noprint"><a class="btn secondary" href="${PORTAL_BASE}">Volver a Mi cuenta</a></p>
</section>`,
  );
}
