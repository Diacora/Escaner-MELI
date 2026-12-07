import type { ColoniaNormalizer, NormalizedColonia } from './coloniaNormalizer';

export interface LabelExtraction {
  packageId: string;
  colonia: NormalizedColonia | null;
  rawColonia: string | null;
  cp: string | null;
}

// "Colonia" tolerante a errores típicos del OCR (C0lonia, Colon1a, Colonla) y sin confundir "Colonial"/"Colón".
const COLONIA_EXPLICIT_RE = /(?:^|[\s,])C[O0]L[O0]N[I1L]A(?![A-Z])\s*[:.;]?\s*(.*)$/i;
const COLONIA_ABBR_RE = /(?:^|[\s,])(?:COL|FRACCIONAMIENTO|FRACC|FRAC|BARRIO)(?=[\s.:]|$)\s*[.:]?\s*:?\s*(.*)$/i;
const COLONIA_STOP_RE = /\s*(?:,|;|\bC\s*\.?\s*P\b|\bCP\b|\bCODIGO POSTAL\b|\bMUNICIPIO\b|\bALCALDIA\b|\bDEL\.|\bMPIO\b|\bREFERENCIA\b|\d{5}).*$/i;
const REFERENCE_LINE_RE = /^\s*REFERENCIA/i;

// En etiquetas recortadas o desgastadas el OCR lee "CP:" como "OP:"/"0P:" y confunde dígitos con letras.
const CP_RE = /(?:^|[^A-Z0-9])(?:C\s*\.?\s*P\s*\.?\s*:?|[O0]\s*\.?\s*P\s*\.?\s*:)\s*([0-9OBSIL]{5})(?![0-9])/i;
const CP_STANDALONE_RE = /(?:^|[,\s])(\d{5})(?:$|[,\s])/;
const CP_DIGIT_FIX: Record<string, string> = { O: '0', B: '8', S: '5', I: '1', L: '1' };

const SENDER_START_RE = /REMITENTE/i;
const SENDER_END_RE = /\bVENTA\b/i;
const RECIPIENT_ANCHOR_RE = /\b(?:D[O0]MICILI[O0]|C\s*\.?\s*P\s*\.?\s*:)/i;

const SHIPMENT_ID_RE = /^\d{10,13}$/;

/**
 * Las etiquetas Flex de Mercado Libre usan un QR con JSON ({"id":"4440...","sender_id":...});
 * las de colecta usan código de barras con el ID directo.
 */
export function extractPackageId(raw: string): string {
  const text = raw.trim();
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && (parsed.id || parsed.shipment_id)) return String(parsed.id ?? parsed.shipment_id);
    } catch {
      const idMatch = text.match(/"id"\s*:\s*"?(\d+)"?/);
      if (idMatch) return idMatch[1];
    }
  }
  return text.replace(/[\/\s]+/g, '-');
}

/** Solo IDs de envío MELI (numéricos de 10–13 dígitos). Descarta el QR de sesión, sacas, etc. */
export function extractShipmentId(raw: string): string | null {
  const id = extractPackageId(raw);
  return SHIPMENT_ID_RE.test(id) ? id : null;
}

/** El bloque del remitente (arriba del código de barras) trae "Fracc."/CP que no son del destinatario. */
export function withoutSenderBlock(lines: string[]): string[] {
  const out: string[] = [];
  let inSender = false;
  for (const line of lines) {
    if (SENDER_START_RE.test(line)) inSender = true;
    if (!inSender) out.push(line);
    else if (SENDER_END_RE.test(line)) inSender = false;
  }
  return out;
}

function recipientSlice(lines: string[]): string[] {
  const anchor = lines.findIndex(l => RECIPIENT_ANCHOR_RE.test(l));
  return anchor >= 0 ? lines.slice(Math.max(0, anchor - 2)) : lines;
}

export function extractCp(lines: string[]): string | null {
  for (const line of lines) {
    const m = line.match(CP_RE);
    if (m) return m[1].toUpperCase().replace(/[OBSIL]/g, c => CP_DIGIT_FIX[c]);
  }
  for (const line of lines) {
    if (!/\b(CP|C\.P|COL|COLONIA|MEX|CDMX|EDO|ESTADO)\b/i.test(line)) continue;
    const m = line.match(CP_STANDALONE_RE);
    if (m) return m[1];
  }
  return null;
}

function valueAfterPrefix(lines: string[], re: RegExp): string | null {
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].trim().match(re);
    if (!m) continue;
    let value = m[1].replace(COLONIA_STOP_RE, '').trim();
    // "Colonia:" al final de la línea y el nombre en la siguiente.
    if (value.length < 3 && i + 1 < lines.length && !REFERENCE_LINE_RE.test(lines[i + 1])) {
      value = lines[i + 1].replace(COLONIA_STOP_RE, '').trim();
    }
    if (value.length >= 3) return value;
  }
  return null;
}

export function extractRawColonia(lines: string[]): string | null {
  const scoped = withoutSenderBlock(lines);
  return valueAfterPrefix(scoped, COLONIA_EXPLICIT_RE) ?? valueAfterPrefix(recipientSlice(scoped), COLONIA_ABBR_RE);
}

export function parseLabel(barcodeValue: string, lines: string[], normalizer: ColoniaNormalizer): LabelExtraction {
  const packageId = extractPackageId(barcodeValue);
  const scoped = withoutSenderBlock(lines);
  const cp = extractCp(scoped);
  const rawColonia = extractRawColonia(scoped);

  let colonia = normalizer.normalize(rawColonia, cp);
  // Solo sin "Colonia:" explícita: buscar por línea podría tomar una colonia mencionada en "Referencia".
  if (!rawColonia) {
    const byLine = normalizer.bestLineMatch(recipientSlice(scoped), cp);
    if (byLine) colonia = byLine;
  }

  return { packageId, colonia, rawColonia, cp };
}
