import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ColoniaNormalizer, cleanColonia, type CatalogEntry } from '../utils/coloniaNormalizer';
import { parseLabel, extractPackageId, extractShipmentId, extractCp, extractRawColonia } from '../utils/labelParser';
import { evaluateFrame, ConfirmationTracker, readingKey, type FrameScan } from '../utils/frameEvaluator';

const catalog: CatalogEntry[] = JSON.parse(readFileSync(new URL('../data/catalogo_colonias.json', import.meta.url), 'utf8'));
const n = new ColoniaNormalizer(catalog);
const empty = new ColoniaNormalizer([]);

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

// --- Normalizador ---

test('limpia prefijos y acentos', () => {
  assert.equal(cleanColonia('Col. Loma Real'), 'LOMA REAL');
  assert.equal(cleanColonia('Fracc. Ventura'), 'VENTURA');
  assert.equal(cleanColonia('Colonia: San Valentín'), 'SAN VALENTIN');
});

test('aliases devuelven el nombre oficial', () => {
  assert.equal(n.normalize('Colinas de Loma Real', '88715')?.colonia, 'LOMA REAL');
  assert.equal(n.normalize('Jardines de Loma Real', '88715')?.colonia, 'LOMA REAL');
  assert.equal(n.normalize('Los Fresnos', '88715')?.colonia, 'LOS FRESNOS RESIDENCIAL');
  assert.equal(n.normalize('Fresnos', null)?.colonia, 'LOS FRESNOS RESIDENCIAL');
  assert.equal(n.normalize('Haciendas', '88614')?.colonia, 'LAS HACIENDAS');
});

test('corrige errores del OCR', () => {
  assert.equal(n.normalize('L0MA B0NITA', '88715')?.colonia, 'LOMA BONITA');
  assert.equal(n.normalize('Lorna Real', '88715')?.colonia, 'LOMA REAL');
  assert.equal(n.normalize('SAN VALENT1N', '88733')?.colonia, 'SAN VALENTIN');
});

test('no confunde colonias parecidas del mismo CP', () => {
  assert.equal(n.normalize('Loma Bonita', '88715')?.colonia, 'LOMA BONITA');
  assert.equal(n.normalize('Loma Real', '88715')?.colonia, 'LOMA REAL');
});

test('CP distinto al del catálogo (foto 3: Loma Real con CP 88716) cae al catálogo completo', () => {
  const r = n.normalize('Loma Real', '88716');
  assert.equal(r?.colonia, 'LOMA REAL');
  assert.equal(r?.matched, true);
});

test('colonias reales fuera del catálogo NO se asignan a otra (fotos 1, 2, 4)', () => {
  for (const c of ['Paseo Residencial', 'Vista Alta', 'Villas del Roble']) {
    const r = n.normalize(c, '88715');
    assert.equal(r?.matched, false, c);
    assert.equal(r?.colonia, cleanColonia(c), c);
  }
});

test('sugerencias priorizan el CP leído', () => {
  const s = n.suggestions('', '88614');
  assert.equal(s[0], 'LAS HACIENDAS');
  assert.equal(n.suggestions('fresn', '88715')[0], 'LOS FRESNOS RESIDENCIAL');
});

test('sin catálogo devuelve el texto limpio', () => {
  assert.equal(empty.normalize('COL. LOMA REAL')?.colonia, 'LOMA REAL');
});

// --- Parser de etiqueta ---

test('ID de envío: QR JSON Flex, código de barras y descartes', () => {
  assert.equal(extractPackageId('{"id":"48147712569","sender_id":123,"hash_code":"x"}'), '48147712569');
  assert.equal(extractShipmentId(' 48129209686 '), '48129209686');
  assert.equal(extractShipmentId('SESSION-AB12CD'), null);
  assert.equal(extractShipmentId('SACA-23'), null);
});

// Texto tal como aparece en la foto 1.
const label1 = [
  'Remitente #1440191315',
  'Hacienda de Sierra Vieja, No. 2, lote 7 S/N, Fracc.',
  'Hacienda del Parque',
  'Cuautitlan Izcalli, MX - MEX - 54769',
  'Venta: 44890068025',
  'XEM3',
  '48147712569',
  '7 SRX1 22:00',
  'XEM3 > SRX1 > SRX1_S0',
  'SAB 03/10/2026',
  'Ashley Maciel del Castillo',
  '(CLOGISTICSPAYER42593)',
  'Domicilio: Calle Cañada 607, Reynosa, Tamaulipas',
  'CP: 88715',
  'Colonia: Paseo Residencial',
  'Referencia:',
];

test('ignora el "Fracc." del remitente (foto 1)', () => {
  assert.equal(extractRawColonia(label1), 'Paseo Residencial');
  assert.equal(extractCp(label1), '88715');
});

test('lee "OP:" como CP en etiqueta recortada (foto 3)', () => {
  assert.equal(extractCp(['Blanca Rdz (YANELIRDZ5242526)', 'Domicilio: Calle España 141, Reynosa, Tamaulipas', 'OP: 88716', 'Colonia: Loma Real']), '88716');
  assert.equal(extractCp(['CP: B87I5']), '88715');
});

test('no toma la colonia mencionada en Referencia (foto 5)', () => {
  const lines = [
    'Manuel santos',
    'Domicilio: Calle Jacarande Poniente 107, Reynosa, Tamaulipas',
    'CP: 88715',
    'Colonia: Los Fresnos',
    'Referencia: Referencia: un árbol de limón frente a la casa color azul celeste Entre: jarillo pte. y paseo los fresnos',
  ];
  const r = parseLabel('48126229054', lines, n);
  assert.equal(r.rawColonia, 'Los Fresnos');
  assert.equal(r.colonia?.colonia, 'LOS FRESNOS RESIDENCIAL');
});

test('"Colonia:" sola en una línea y el nombre en la siguiente', () => {
  assert.equal(extractRawColonia(['Colonia:', 'Vista Alta']), 'Vista Alta');
  assert.equal(extractRawColonia(['C0lonia: Ventura']), 'Ventura');
});

test('no confunde "Calle Colón"/"Colonial" con colonia', () => {
  assert.equal(extractRawColonia(['Calle Colón 23', 'Av. Colonial 5', 'Colonia: Ventura']), 'Ventura');
});

test('sin "Colonia:" usa coincidencia por línea del destinatario', () => {
  const r = parseLabel('48100000000', ['Maria Lopez', 'Domicilio: Calle 5', 'Fracc Loma Bonita'], n);
  assert.equal(r.colonia?.colonia, 'LOMA BONITA');
});

// --- Atomicidad por frame ---

const barcode = (value: string, x = 0.2, y = 0.2) => ({ value, format: 'code-128', x, y, w: 0.5, h: 0.08 });
const line = (text: string, x = 0.15, y = 0.6) => ({ text, x, y, w: 0.4, h: 0.03 });

test('frame con código + colonia de la misma etiqueta => label', () => {
  const scan: FrameScan = { width: 1080, height: 1920, barcodes: [barcode('48147712569')], lines: [line('CP: 88715', 0.15, 0.55), line('Colonia: Los Fresnos')] };
  const ev = evaluateFrame(scan, n);
  assert.equal(ev.kind, 'label');
  if (ev.kind === 'label') {
    assert.equal(ev.packageId, '48147712569');
    assert.equal(ev.extraction.colonia?.colonia, 'LOS FRESNOS RESIDENCIAL');
  }
});

test('QR JSON y Code128 con el mismo ID cuentan como una sola etiqueta', () => {
  const scan: FrameScan = {
    width: 1080, height: 1920,
    barcodes: [barcode('48147712569'), { ...barcode('{"id":"48147712569"}', 0.6, 0.55), w: 0.15, h: 0.08 }],
    lines: [line('Colonia: Ventura')],
  };
  assert.equal(evaluateFrame(scan, n).kind, 'label');
});

test('dos etiquetas distintas en cámara => ambiguo (0 cruces)', () => {
  const scan: FrameScan = { width: 1080, height: 1920, barcodes: [barcode('48147712569'), barcode('48129209686', 0.2, 0.8)], lines: [line('Colonia: Ventura')] };
  assert.equal(evaluateFrame(scan, n).kind, 'ambiguous');
});

test('colonia lejos del código (otro paquete) no se usa', () => {
  const scan: FrameScan = { width: 1080, height: 1920, barcodes: [{ ...barcode('48147712569', 0.05, 0.02), w: 0.2, h: 0.03 }], lines: [line('Colonia: Ventura', 0.6, 0.95)] };
  assert.equal(evaluateFrame(scan, n).kind, 'barcode-only');
});

test('QR de sesión o de saca no cuenta como paquete', () => {
  const scan: FrameScan = { width: 1080, height: 1920, barcodes: [barcode('SESSION-ABC123')], lines: [line('Colonia: Ventura')] };
  assert.equal(evaluateFrame(scan, n).kind, 'empty');
});

test('confirmación exige 2 frames iguales seguidos', () => {
  const t = new ConfirmationTracker(2);
  const scan: FrameScan = { width: 1080, height: 1920, barcodes: [barcode('48147712569')], lines: [line('Colonia: Ventura')] };
  const ev = evaluateFrame(scan, n);
  assert.equal(ev.kind, 'label');
  if (ev.kind !== 'label') return;
  assert.equal(t.push(readingKey(ev)), 1);
  t.keepIfSamePackage('48147712569');
  assert.equal(t.push(readingKey(ev)), 2);
  assert.equal(t.push('48147712569|LOMA REAL'), 1);
  t.keepIfSamePackage('48129209686');
  assert.equal(t.push('48147712569|LOMA REAL'), 1);
});

console.log(`\n${passed} pruebas OK`);
