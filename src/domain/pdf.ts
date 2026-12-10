import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import type { PdfContentCheck } from './invoicing.js';

/**
 * Minimal, bounded checks of a PDF received from the invoicing provider. The platform never renders a
 * PDF or interprets its objects: it checks the magic bytes, the size, that it is not encrypted, and —
 * optionally — searches the raw and Flate-inflated bytes (bounded output, zip-bomb safe) for the buyer's
 * document number and the issuer NIT.
 */

export const MAX_PDF_BYTES = 5 * 1024 * 1024;
/** Total inflated bytes across all streams of one PDF (content check only). */
export const MAX_INFLATED_BYTES = 20 * 1024 * 1024;
const MAX_STREAMS = 2000;

export type PdfProblem = 'invalid_pdf' | 'encrypted_pdf' | 'pdf_too_large';

export function checkPdf(
  buf: Buffer,
  maxBytes = MAX_PDF_BYTES,
): { ok: true; sha256: string } | { ok: false; reason: PdfProblem } {
  if (buf.length > maxBytes) return { ok: false, reason: 'pdf_too_large' };
  if (buf.length < 16 || buf.subarray(0, 5).toString('latin1') !== '%PDF-')
    return { ok: false, reason: 'invalid_pdf' };
  if (
    !buf
      .subarray(Math.max(0, buf.length - 4096))
      .toString('latin1')
      .includes('%%EOF')
  )
    return { ok: false, reason: 'invalid_pdf' };
  // An /Encrypt entry (trailer or cross-reference stream dictionary): refused, we could not read it and the
  // customer might not either. Conservative: the name anywhere in the file counts.
  if (/\/Encrypt(?![A-Za-z0-9])/.test(buf.toString('latin1'))) return { ok: false, reason: 'encrypted_pdf' };
  return { ok: true, sha256: createHash('sha256').update(buf).digest('hex') };
}

/**
 * The text of the literal strings `( … )` of content streams. Strings separated only by kerning numbers (a `TJ`
 * array such as `[(10)-20(00)]`) are joined, so a number split by the typesetter is found; other strings are
 * separated by a space. PDF structure (offsets, lengths, object numbers) is never searched.
 */
function literalText(s: string): string {
  let out = '';
  let last = -1;
  for (const m of s.matchAll(/\(((?:\\.|[^\\()]){0,2000})\)/g)) {
    const gap = last < 0 ? '' : s.slice(last, m.index);
    if (last >= 0 && !/^[\s\d.-]*$/.test(gap)) out += ' ';
    out += (m[1] as string).replace(/\\(.)/g, '$1');
    last = (m.index ?? 0) + m[0].length;
  }
  return out;
}

/** The digits as a whole number (not part of a longer digit run). */
const hasNumber = (text: string, digits: string) =>
  new RegExp(`(?<![0-9])${digits.replace(/[^0-9A-Za-z-]/g, '')}(?![0-9])`).test(text);

/**
 * `verified` when every needle (digits) appears; `not_found` when the document was readable but a needle
 * is missing; `unreadable` when its compressed streams could not be inflated, or the inflate budget was
 * exhausted first.
 */
export function pdfContentCheck(
  buf: Buffer,
  needles: string[],
  o: { maxInflatedBytes?: number } = {},
): PdfContentCheck {
  const wanted = [...new Set(needles.filter((n) => n.length > 0))];
  if (wanted.length === 0) return 'verified';
  const found = new Set<string>();
  const scan = (text: string) => {
    for (const n of wanted) if (!found.has(n) && hasNumber(text, n)) found.add(n);
  };
  const raw = buf.toString('latin1');
  // Uncompressed content streams: their text strings only.
  scan(literalText(raw));
  let budget = o.maxInflatedBytes ?? MAX_INFLATED_BYTES;
  let inflated = 0;
  let flateStreams = 0;
  let exhausted = false;
  let streams = 0;
  const re = /stream\r?\n/g;
  for (let m = re.exec(raw); m && found.size < wanted.length; m = re.exec(raw)) {
    if (++streams > MAX_STREAMS) break;
    // The stream dictionary sits between `N G obj` and `stream` (nested dictionaries included).
    const objStart = raw.lastIndexOf('obj', m.index);
    const dict = raw.slice(Math.max(0, objStart, m.index - 4096), m.index);
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;
    re.lastIndex = end + 'endstream'.length;
    if (!dict.includes('/FlateDecode')) continue;
    flateStreams++;
    if (budget <= 0) {
      exhausted = true;
      break;
    }
    try {
      const out = inflateSync(buf.subarray(start, end), { maxOutputLength: budget });
      budget -= out.length;
      inflated++;
      scan(literalText(out.toString('latin1')));
    } catch (e) {
      // Output limit reached (zip bomb or simply too much text): stop inflating.
      if (e instanceof RangeError || (e as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') {
        exhausted = true;
        break;
      }
      // A corrupt stream: skip it.
    }
  }
  if (found.size === wanted.length) return 'verified';
  // Unreadable: compressed content we could not (fully) inflate. Plain-text PDFs were read as they are.
  if (exhausted || (flateStreams > 0 && inflated === 0)) return 'unreadable';
  return 'not_found';
}
