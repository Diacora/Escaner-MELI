const TRACKING_ID_RE = /^\d{10,15}$/;
const TRACKING_1D_RE = /^\d{8,22}$/;
const STRICT_OCR_LABELED_ID_RE =
  /(?:\bENV[IÍ1]O\b|\bGU[IÍ1]A\b|\bSHIPMENT(?:\s*ID)?\b|\bPACK\s*ID\b|\bTRACKING(?:\s*ID)?\b)\s*[:#.-]?\s*(\d{10,15})\b/i;
const STANDALONE_OCR_ID_RE = /^\s*(\d{11,15})\s*$/;
const PHONE_LINE_RE = /\b(?:TEL[EÉ]?FONO?|CEL\.?|CELULAR|WHATSAPP)\b/i;
const SESSION_QR_RE = /^SESSION-/i;
const MELI_HOSTNAME_RE =
  /(?:^|\.)(?:mercadolibre|mercadolivre|meli)\.(?:com(?:\.[a-z]{2})?|[a-z]{2,3})$/i;

const JSON_ID_KEYS = ['id', 'shipment_id', 'shipmentId', 'shipping_id', 'tracking_id', 'trackingId'] as const;
const URL_ID_PARAMS = ['id', 'shipment_id', 'shipmentId', 'shipping_id', 'tracking_id', 'trackingId'] as const;

export function isValidTrackingId(value: string | null | undefined): boolean {
  if (!value) return false;
  return TRACKING_1D_RE.test(value.trim().replace(/[\s-]+/g, ''));
}

export function extractTrackingIdFrom1D(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/[\s-]+/g, '');
  return TRACKING_1D_RE.test(cleaned) ? cleaned : null;
}

function isAllowedMeliHostname(hostname: string): boolean {
  return MELI_HOSTNAME_RE.test(hostname.trim().toLowerCase());
}

/**
 * Extracts a Mercado Libre tracking/shipment ID (10–15 digits) from a QR payload.
 * Supports:
 * - MELI Flex JSON payloads: {"id":"4440...","sender_id":...} / {"shipment_id":...}
 * - Plain 10–15 digit numeric QRs
 * - Strict Mercado Libre domain URLs (mercadolibre / mercadolivre / meli only)
 * - Explicit shipping key-value strings (e.g. "ENVIO: 48669439815")
 * Rejects SESSION-* join QRs and non-MELI URLs (promotional/manufacturer QRs).
 */
export function extractTrackingIdFromQr(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || SESSION_QR_RE.test(trimmed)) return null;

  // 1. Plain numeric tracking ID
  if (TRACKING_ID_RE.test(trimmed)) {
    return trimmed;
  }

  // 2. JSON payload (standard MELI Flex QR)
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        for (const key of JSON_ID_KEYS) {
          const val = parsed[key];
          if (val !== undefined && val !== null) {
            const candidate = String(val).trim();
            if (TRACKING_ID_RE.test(candidate)) return candidate;
          }
        }
      }
    } catch {
      const regexMatch = trimmed.match(
        /"(?:id|shipment_id|shipmentId|shipping_id|tracking_id|trackingId)"\s*:\s*"?(\d{10,15})"?/i
      );
      if (regexMatch) return regexMatch[1];
    }
    return null;
  }

  // 3. URL payload: strictly allow Mercado Libre / MELI domains only
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (!isAllowedMeliHostname(url.hostname)) {
        return null;
      }

      for (const param of URL_ID_PARAMS) {
        const val = url.searchParams.get(param)?.trim();
        if (val && TRACKING_ID_RE.test(val)) {
          return val;
        }
      }

      const pathSegments = url.pathname.split('/').filter(Boolean);
      for (const segment of pathSegments) {
        if (TRACKING_ID_RE.test(segment)) {
          return segment;
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  // 4. Labeled shipping text (never arbitrary URLs or promo text)
  if (/^[a-z0-9-]+\.[a-z]{2,}\//i.test(trimmed)) {
    // Bare domain without scheme: try strict MELI check
    return extractTrackingIdFromQr(`https://${trimmed}`);
  }

  const labeledMatch = trimmed.match(STRICT_OCR_LABELED_ID_RE);
  if (labeledMatch) {
    return labeledMatch[1];
  }

  return null;
}

/**
 * Extracts a tracking ID from OCR text lines (e.g. "Envío: 48669439815").
 * Uses 11–15 digits for unlabeled standalone lines to avoid confusing 10-digit phone numbers.
 */
export function extractTrackingIdFromOcrLines(lines: string[]): string | null {
  for (const line of lines) {
    const labeled = line.match(STRICT_OCR_LABELED_ID_RE);
    if (labeled) return labeled[1];
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (PHONE_LINE_RE.test(line)) continue;
    if (i > 0 && PHONE_LINE_RE.test(lines[i - 1])) continue;
    const standalone = line.match(STANDALONE_OCR_ID_RE);
    if (standalone) return standalone[1];
  }

  return null;
}

/**
 * Generates a collision-resistant synthetic document ID for ID-less colonia-only scans.
 * Compatible with Firestore document ID rules and offline outbox deduplication.
 */
export function generateSyntheticNoId(): string {
  const timePart = Date.now().toString(36).toUpperCase().slice(-4).padStart(4, '0');
  const randPart = Math.floor(Math.random() * 1679616)
    .toString(36)
    .toUpperCase()
    .padStart(4, '0')
    .slice(0, 4);
  return `NOID-${timePart}${randPart}`;
}

export function isSyntheticNoId(code: string | null | undefined): boolean {
  if (!code) return false;
  return /^NOID-/i.test(code.trim());
}

/**
 * Validates and normalizes a manual or pasted tracking ID for NOID-* reconciliation.
 * Accepts MELI QR JSON/URL payloads, 1D tracking digits, or 6–32 char alphanumeric IDs;
 * rejects NOID-* placeholders, SESSION-* codes, and malformed strings.
 */
export function normalizeManualTrackingCode(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const extracted = extractTrackingIdFromQr(trimmed) ?? extractTrackingIdFrom1D(trimmed);
  const candidate = (extracted ?? trimmed.replace(/\s+/g, '')).trim();
  if (!candidate || isSyntheticNoId(candidate) || SESSION_QR_RE.test(candidate)) {
    return null;
  }
  if (!/^[A-Za-z0-9_-]{6,32}$/.test(candidate)) {
    return null;
  }
  return candidate;
}
