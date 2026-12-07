export interface CatalogEntry {
  cp?: string;
  nombre_oficial: string;
  aliases?: string[];
}

export interface NormalizedColonia {
  colonia: string;
  score: number;
  matched: boolean;
  cp?: string;
}

export const AUTO_MATCH_THRESHOLD = 0.82;

const PREFIX_RE = /^(COLONIA|COL|FRACCIONAMIENTO|FRACC|FRAC|BARRIO|BO|UNIDAD HABITACIONAL|U HAB|UHAB|UH|RESIDENCIAL|RES|PRIVADA|PRIV|EJIDO|PUEBLO|CONJUNTO HABITACIONAL|CONJ HAB|CONJ|ZONA|LOTIFICACION|AMPLIACION|AMPL|AMP)\b\s*/;
const SECTION_RE = /\s+(SECCION|SECC|SEC|ETAPA|FASE|SECTOR)\s*[0-9IVX]+$/;

const OCR_DIGIT_TO_LETTER: Record<string, string> = { '0': 'O', '1': 'I', '5': 'S', '8': 'B', '6': 'G', '2': 'Z' };

export function basicNormalize(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Las etiquetas térmicas desgastadas producen dígitos dentro de palabras ("L0MA" -> "LOMA").
function fixOcrTokens(text: string): string {
  return text
    .split(' ')
    .map(token => {
      const letters = token.replace(/[^A-Z]/g, '').length;
      if (letters === 0 || letters < token.length / 2) return token;
      return token.replace(/[0-9]/g, d => OCR_DIGIT_TO_LETTER[d] ?? d);
    })
    .join(' ');
}

export function cleanColonia(input: string): string {
  let text = fixOcrTokens(basicNormalize(input));
  let previous = '';
  while (previous !== text) {
    previous = text;
    text = text.replace(PREFIX_RE, '').trim();
  }
  return text;
}

function stripSection(text: string): string {
  return text.replace(SECTION_RE, '').trim();
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = new Array(b.length + 1);
  let curr = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length];
}

export function jaroWinkler(a: string, b: string): number {
  if (a === b) return 1;
  if (!a.length || !b.length) return 0;
  const matchWindow = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const aMatches = new Array(a.length).fill(false);
  const bMatches = new Array(b.length).fill(false);
  let matches = 0;
  for (let i = 0; i < a.length; i++) {
    const start = Math.max(0, i - matchWindow);
    const end = Math.min(i + matchWindow + 1, b.length);
    for (let j = start; j < end; j++) {
      if (bMatches[j] || a[i] !== b[j]) continue;
      aMatches[i] = true;
      bMatches[j] = true;
      matches++;
      break;
    }
  }
  if (!matches) return 0;
  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < a.length; i++) {
    if (!aMatches[i]) continue;
    while (!bMatches[k]) k++;
    if (a[i] !== b[k]) transpositions++;
    k++;
  }
  const jaro = (matches / a.length + matches / b.length + (matches - transpositions / 2) / matches) / 3;
  let prefix = 0;
  while (prefix < 4 && prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  return jaro + prefix * 0.1 * (1 - jaro);
}

export function similarity(a: string, b: string): number {
  if (!a || !b) return 0;
  const maxLen = Math.max(a.length, b.length);
  const levRatio = 1 - levenshtein(a, b) / maxLen;
  return 0.5 * levRatio + 0.5 * jaroWinkler(a, b);
}

interface PreparedEntry {
  official: string;
  cp?: string;
  key: string;
  keyNoSection: string;
}

export class ColoniaNormalizer {
  private entries: PreparedEntry[] = [];
  private byCp = new Map<string, PreparedEntry[]>();

  constructor(catalog: CatalogEntry[]) {
    for (const entry of catalog) {
      if (!entry || !entry.nombre_oficial) continue;
      const official = entry.nombre_oficial.trim();
      const keys = new Set([official, ...(entry.aliases ?? [])].map(cleanColonia).filter(Boolean));
      for (const key of keys) {
        this.entries.push({ official, cp: entry.cp, key, keyNoSection: stripSection(key) });
      }
    }
    for (const prepared of this.entries) {
      if (!prepared.cp) continue;
      const list = this.byCp.get(prepared.cp) ?? [];
      list.push(prepared);
      this.byCp.set(prepared.cp, list);
    }
  }

  get hasCatalog(): boolean {
    return this.entries.length > 0;
  }

  get coloniaNames(): string[] {
    return Array.from(new Set(this.entries.map(e => e.official))).sort((a, b) => a.localeCompare(b));
  }

  private scoreAgainst(query: string, candidates: PreparedEntry[]): { best: PreparedEntry | null; score: number } {
    const q = cleanColonia(query);
    const qNoSection = stripSection(q);
    let best: PreparedEntry | null = null;
    let score = 0;
    if (!q) return { best, score };
    for (const c of candidates) {
      const s = Math.max(similarity(q, c.key), similarity(qNoSection, c.keyNoSection));
      if (s > score) {
        score = s;
        best = c;
      }
    }
    return { best, score };
  }

  /**
   * El CP acota los candidatos: el OCR lee dígitos mucho mejor que nombres,
   * así que si hay CP se compara solo contra las colonias de ese CP.
   */
  normalize(rawColonia: string | null, cp?: string | null): NormalizedColonia | null {
    const cpCandidates = cp ? this.byCp.get(cp) : undefined;

    if (!this.hasCatalog) {
      if (!rawColonia) return null;
      const cleaned = cleanColonia(rawColonia);
      return cleaned.length > 2 ? { colonia: cleaned, score: 0, matched: false, cp: cp ?? undefined } : null;
    }

    if (!rawColonia) {
      if (cpCandidates) {
        const unique = Array.from(new Set(cpCandidates.map(c => c.official)));
        if (unique.length === 1) return { colonia: unique[0], score: 0.9, matched: true, cp: cp ?? undefined };
      }
      return null;
    }

    const pool = cpCandidates && cpCandidates.length ? cpCandidates : this.entries;
    let { best, score } = this.scoreAgainst(rawColonia, pool);

    if (pool !== this.entries && score < AUTO_MATCH_THRESHOLD) {
      // CP mal leído: reintentar contra todo el catálogo.
      const global = this.scoreAgainst(rawColonia, this.entries);
      if (global.score > score) ({ best, score } = global);
    }

    if (best && score >= AUTO_MATCH_THRESHOLD) {
      return { colonia: best.official, score, matched: true, cp: best.cp ?? cp ?? undefined };
    }
    return { colonia: cleanColonia(rawColonia), score, matched: false, cp: cp ?? undefined };
  }

  /** Para etiquetas sin prefijo "Col.": busca la línea que mejor coincide con el catálogo. */
  bestLineMatch(lines: string[], cp?: string | null): NormalizedColonia | null {
    if (!this.hasCatalog) return null;
    const pool = (cp && this.byCp.get(cp)) || this.entries;
    let bestResult: NormalizedColonia | null = null;
    for (const line of lines) {
      const cleaned = cleanColonia(line);
      if (cleaned.length < 3 || cleaned.length > 40) continue;
      const { best, score } = this.scoreAgainst(line, pool);
      if (best && score >= AUTO_MATCH_THRESHOLD && (!bestResult || score > bestResult.score)) {
        bestResult = { colonia: best.official, score, matched: true, cp: best.cp ?? cp ?? undefined };
      }
    }
    return bestResult;
  }

  /** Lista para el selector manual: las colonias del CP leído suben al inicio. */
  suggestions(query: string, cp?: string | null, limit = 8): string[] {
    if (!this.hasCatalog) return [];
    const q = cleanColonia(query);
    const bestByOfficial = new Map<string, number>();
    for (const e of this.entries) {
      let score = q ? Math.max(similarity(q, e.key), e.key.includes(q) ? 0.95 : 0) : 0;
      if (cp && e.cp === cp) score += 0.1;
      bestByOfficial.set(e.official, Math.max(bestByOfficial.get(e.official) ?? 0, score));
    }
    return Array.from(bestByOfficial.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, limit)
      .map(([name]) => name);
  }
}

export function toTitle(text: string): string {
  return text.toLowerCase().replace(/\b([a-z])/g, c => c.toUpperCase());
}
