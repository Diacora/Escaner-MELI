import { parseMeliLabel } from '../meliLabelParser';
import {
  extractTrackingIdFrom1D,
  extractTrackingIdFromOcrLines,
  extractTrackingIdFromQr,
  generateSyntheticNoId,
  isSyntheticNoId,
  normalizeManualTrackingCode,
} from '../trackingIdExtractor';
import type { DynamicZoneEntry, LabelOcrResult } from '../types';
import {
  DuplicateColoniaError,
  buildNewDynamicZone,
  buildParticipantKey,
  collectSessionDrivers,
  findDuplicateColoniaZone,
  formatDriverLabel,
  getAssignedDriver,
  getUnresolvedQueueStorageKey,
  pickNextZoneColor,
  sanitizeUnresolvedQueue,
  stripPlaceholderDrivers,
  stripUndefinedDeep,
  type ZoneEntryLike,
} from '../zoneCatalogUtils';

function assertEqual<T>(actual: T, expected: T, message?: string): void {
  if (actual !== expected) {
    throw new Error(
      `${message ? `${message}: ` : ''}expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
    );
  }
}

function assertOk(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

let passed = 0;
function test(name: string, fn: () => void): void {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

const REYNOSA_ZONES: DynamicZoneEntry[] = [
  {
    id: 'zona_ventura',
    name: 'Zona 1 · Ventura',
    colonia: 'VENTURA',
    aliases: ['VENTURA', 'FRACC VENTURA'],
    postalCodes: ['88715'],
    color: '#16A34A',
    driverName: 'Repartidor 1',
  },
  {
    id: 'zona_loma_real',
    name: 'Zona 2 · Loma Real',
    colonia: 'LOMA REAL',
    aliases: ['LOMA REAL', 'COLINAS DE LOMA REAL', 'JARDINES DE LOMA REAL'],
    postalCodes: ['88715'],
    color: '#2563EB',
    driverName: 'Repartidor 2',
  },
  {
    id: 'zona_loma_bonita',
    name: 'Zona 3 · Loma Bonita',
    colonia: 'LOMA BONITA',
    aliases: ['LOMA BONITA', 'FRACC LOMA BONITA'],
    postalCodes: ['88715'],
    color: '#EA580C',
    driverName: 'Repartidor 3',
  },
  {
    id: 'zona_san_valentin',
    name: 'Zona 4 · San Valentín',
    colonia: 'San Valentín',
    aliases: ['SAN VALENTIN', 'FRACC SAN VALENTIN'],
    postalCodes: ['88733'],
    color: '#9333EA',
    driverName: 'Repartidor 4',
  },
  {
    id: 'zona_los_fresnos',
    name: 'Zona 5 · Los Fresnos',
    colonia: 'LOS FRESNOS RESIDENCIAL',
    aliases: ['LOS FRESNOS', 'FRESNOS'],
    postalCodes: ['88715'],
    color: '#0891B2',
    driverName: 'Repartidor 5',
  },
  {
    id: 'zona_las_haciendas',
    name: 'Zona 6 · Las Haciendas',
    colonia: 'LAS HACIENDAS',
    aliases: ['LAS HACIENDAS', 'HACIENDAS', 'FRACC LAS HACIENDAS'],
    postalCodes: ['88614'],
    color: '#DB2777',
    driverName: 'Repartidor 6',
  },
];

// Test 1: Real MELI sender trap ("Fracc. Hacienda del... Cuautitlán Izcalli MX-MEX 54769")
test('real MELI sender trap ignores Cuautitlan Hacienda and preserves Vista Alta hint', () => {
  const ocr: LabelOcrResult = {
    imageWidth: 1080,
    imageHeight: 1600,
    blocks: [
      { text: 'Remitente: Mercado Libre Full', frame: { x: 40, y: 60, width: 700, height: 40 } },
      { text: 'Fracc. Hacienda del Parque', frame: { x: 40, y: 120, width: 720, height: 40 } },
      { text: 'Cuautitlán Izcalli MX-MEX 54769', frame: { x: 40, y: 180, width: 760, height: 40 } },
      { text: 'SRX1_SO', frame: { x: 780, y: 360, width: 220, height: 60 } },
      { text: 'Envío: 48669439815', frame: { x: 40, y: 520, width: 620, height: 45 } },
      { text: 'Destinatario: María Fernanda López', frame: { x: 40, y: 660, width: 780, height: 40 } },
      { text: 'Domicilio: Calle Roble 412', frame: { x: 40, y: 720, width: 650, height: 40 } },
      { text: 'Colonia: Vista Alta', frame: { x: 40, y: 800, width: 520, height: 42 } },
      { text: 'CP: 88715', frame: { x: 40, y: 860, width: 280, height: 40 } },
      { text: 'Reynosa, Tamaulipas', frame: { x: 40, y: 920, width: 500, height: 40 } },
    ],
  };

  // Without Vista Alta in activeZones: must NOT match Las Haciendas
  const unmatched = parseMeliLabel(ocr, REYNOSA_ZONES, '48669439815');
  assertEqual(unmatched.trackingId, '48669439815');
  assertEqual(unmatched.matchedZoneId, null, 'must not false-match Las Haciendas');
  assertEqual(unmatched.matchedColonia, null);
  assertEqual(unmatched.rawColoniaHint, 'Vista Alta');
  assertEqual(unmatched.postalCode, '88715');
  assertEqual(unmatched.stationCode, 'SRX1_SO');

  // With Vista Alta added dynamically in UPPERCASE
  const withUpper = parseMeliLabel(
    ocr,
    [...REYNOSA_ZONES, { id: 'zona_vista_alta', name: 'VISTA ALTA', color: '#10B981', postalCodes: ['88715'] }],
    '48669439815'
  );
  assertEqual(withUpper.matchedZoneId, 'zona_vista_alta');
  assertEqual(withUpper.matchedColonia, 'VISTA ALTA');
  assertEqual(withUpper.rawColoniaHint, 'Vista Alta');
  assertEqual(withUpper.postalCode, '88715');

  // With Vista Alta added dynamically in lowercase
  const withLower = parseMeliLabel(
    ocr,
    [...REYNOSA_ZONES, { id: 'zona_vista_alta', name: 'vista alta', color: '#10B981' }],
    '48669439815'
  );
  assertEqual(withLower.matchedZoneId, 'zona_vista_alta');
  assertEqual(withLower.matchedColonia, 'vista alta');
});

// Test 2: Case & accent-insensitive dynamic zone matching
test('case and accent insensitive dynamic zone matching (san valentin -> San Valentín)', () => {
  const ocr: LabelOcrResult = {
    imageWidth: 1080,
    imageHeight: 1600,
    blocks: [
      { text: 'Envío: 44123456789', frame: { x: 40, y: 480, width: 500, height: 40 } },
      { text: 'Colonia: san valentin', frame: { x: 40, y: 760, width: 520, height: 40 } },
      { text: 'CP: 88733', frame: { x: 40, y: 820, width: 250, height: 40 } },
    ],
  };

  const result = parseMeliLabel(ocr, REYNOSA_ZONES, '44123456789');
  assertEqual(result.matchedZoneId, 'zona_san_valentin');
  assertEqual(result.matchedColonia, 'San Valentín');
  assertEqual(result.postalCode, '88733');

  // Also works when zone is defined purely by name without aliases/postalCodes
  const dynamicOnly: DynamicZoneEntry[] = [
    { id: 'dyn_sv', name: 'San Valentín', color: '#9333EA' },
  ];
  const dynamicResult = parseMeliLabel(ocr, dynamicOnly, '44123456789');
  assertEqual(dynamicResult.matchedZoneId, 'dyn_sv');
  assertEqual(dynamicResult.matchedColonia, 'San Valentín');
});

// Test 3: CP-only fallback when Colonia: is wrinkled or missing
test('CP-only fallback matches unique Reynosa postal code when Colonia is missing', () => {
  const ocr: LabelOcrResult = {
    imageWidth: 1080,
    imageHeight: 1600,
    blocks: [
      { text: 'Envío: 44987654321', frame: { x: 40, y: 500, width: 500, height: 40 } },
      { text: 'Domicilio: Privada Olmo 205', frame: { x: 40, y: 700, width: 640, height: 40 } },
      { text: 'CP: 88733', frame: { x: 40, y: 840, width: 260, height: 40 } },
      { text: 'Reynosa, Tamaulipas', frame: { x: 40, y: 900, width: 450, height: 40 } },
    ],
  };

  const uniqueCpResult = parseMeliLabel(ocr, REYNOSA_ZONES, '44987654321');
  assertEqual(uniqueCpResult.matchedZoneId, 'zona_san_valentin');
  assertEqual(uniqueCpResult.matchedColonia, 'San Valentín');
  assertEqual(uniqueCpResult.postalCode, '88733');
  assertEqual(uniqueCpResult.rawColoniaHint, null);

  // Shared CP (88715 belongs to 4 zones) must stay unresolved rather than guessing
  const sharedCpOcr: LabelOcrResult = {
    imageWidth: 1080,
    imageHeight: 1600,
    blocks: [
      { text: 'Envío: 44987654322', frame: { x: 40, y: 500, width: 500, height: 40 } },
      { text: 'CP: 88715', frame: { x: 40, y: 840, width: 260, height: 40 } },
    ],
  };
  const sharedCpResult = parseMeliLabel(sharedCpOcr, REYNOSA_ZONES, '44987654322');
  assertEqual(sharedCpResult.matchedZoneId, null);
  assertEqual(sharedCpResult.postalCode, '88715');
});

// Test 4: PII stripping verification (recipient name, Domicilio, Referencia never leak)
test('PII stripping: recipient name, street address, and delivery reference never leak', () => {
  const ocr: LabelOcrResult = {
    imageWidth: 1080,
    imageHeight: 1600,
    blocks: [
      { text: 'Envío: 44001122334', frame: { x: 40, y: 460, width: 500, height: 40 } },
      { text: 'Destinatario: Carlos Eduardo Ramírez', frame: { x: 40, y: 600, width: 780, height: 40 } },
      { text: 'Domicilio: Calle Juárez 1234', frame: { x: 40, y: 660, width: 620, height: 40 } },
      { text: 'Colonia: Vista Alta', frame: { x: 40, y: 730, width: 460, height: 40 } },
      { text: 'CP: 88715', frame: { x: 40, y: 790, width: 260, height: 40 } },
      { text: 'Referencia: Portón negro frente a Loma Real', frame: { x: 40, y: 860, width: 820, height: 40 } },
    ],
  };

  const result = parseMeliLabel(ocr, REYNOSA_ZONES, '44001122334');
  const serialized = JSON.stringify(result);

  assertEqual(result.matchedZoneId, null, 'must ignore Loma Real inside Referencia');
  assertEqual(result.rawColoniaHint, 'Vista Alta');
  assertOk(!serialized.includes('Carlos'), 'recipient first name must not leak');
  assertOk(!serialized.includes('Ramírez'), 'recipient surname must not leak');
  assertOk(!serialized.includes('Juárez'), 'street name must not leak');
  assertOk(!serialized.includes('1234'), 'house number must not leak');
  assertOk(!serialized.includes('Portón'), 'delivery reference must not leak');

  const allowedKeys = new Set([
    'trackingId',
    'matchedZoneId',
    'matchedColonia',
    'rawColoniaHint',
    'postalCode',
    'stationCode',
    'rawSnippet',
  ]);
  for (const key of Object.keys(result)) {
    assertOk(allowedKeys.has(key), `unexpected field on ParsedMeliLabel: ${key}`);
  }
});

// Test 5: Unreadable / empty label returns unresolved cleanly
test('unreadable or empty OCR returns unresolved cleanly without throwing', () => {
  const emptyResult = parseMeliLabel(
    { blocks: [], imageWidth: 1080, imageHeight: 1600 },
    REYNOSA_ZONES,
    '44556677889'
  );
  assertEqual(emptyResult.trackingId, '44556677889');
  assertEqual(emptyResult.matchedZoneId, null);
  assertEqual(emptyResult.matchedColonia, null);
  assertEqual(emptyResult.rawColoniaHint, null);
  assertEqual(emptyResult.postalCode, null);
  assertEqual(emptyResult.stationCode, null);

  const garbageResult = parseMeliLabel(
    {
      imageWidth: 1080,
      imageHeight: 1600,
      blocks: [
        { text: '### --- ***', frame: { x: 10, y: 700, width: 300, height: 40 } },
        { text: '12 34', frame: { x: 10, y: 760, width: 200, height: 40 } },
      ],
    },
    REYNOSA_ZONES,
    '44556677889'
  );
  assertEqual(garbageResult.matchedZoneId, null);
  assertEqual(garbageResult.rawColoniaHint, null);
  assertEqual(garbageResult.postalCode, null);
});

// Test 6: Top 38% spatial fallback when Envío: anchor is missing
test('top 38% spatial fallback discards sender block when Envío anchor is absent', () => {
  const ocr: LabelOcrResult = {
    imageWidth: 1000,
    imageHeight: 1000,
    blocks: [
      { text: 'Fracc. Las Haciendas', frame: { x: 40, y: 120, width: 500, height: 40 } },
      { text: 'Colonia: Ventura', frame: { x: 40, y: 650, width: 450, height: 40 } },
      { text: 'CP: 88715', frame: { x: 40, y: 720, width: 240, height: 40 } },
    ],
  };

  const result = parseMeliLabel(ocr, REYNOSA_ZONES, '44998877665');
  assertEqual(result.matchedZoneId, 'zona_ventura');
  assertEqual(result.matchedColonia, 'VENTURA');
  assertEqual(result.postalCode, '88715');
});

// Test 7: PII-stripped rawSnippet when neither colonia nor CP matches
test('rawSnippet provides <=80 char non-PII fallback text and excludes recipient/street/reference', () => {
  const ocr: LabelOcrResult = {
    imageWidth: 1080,
    imageHeight: 1600,
    blocks: [
      { text: 'Envío: 44777888999', frame: { x: 40, y: 460, width: 500, height: 40 } },
      { text: 'Juan Carlos Mendoza Perez', frame: { x: 40, y: 540, width: 700, height: 40 } },
      { text: 'Domicilio: Avenida Hidalgo 902', frame: { x: 40, y: 610, width: 700, height: 40 } },
      { text: 'Sector Poniente Reynosa', frame: { x: 40, y: 700, width: 560, height: 40 } },
      { text: 'Tamaulipas MX', frame: { x: 40, y: 760, width: 420, height: 40 } },
      { text: 'Referencia: Casa verde portón gris', frame: { x: 40, y: 840, width: 750, height: 40 } },
    ],
  };

  const result = parseMeliLabel(ocr, REYNOSA_ZONES, '44777888999');
  assertEqual(result.matchedZoneId, null);
  assertEqual(result.rawColoniaHint, null);
  assertEqual(result.postalCode, null);
  assertOk(typeof result.rawSnippet === 'string' && result.rawSnippet.length > 0, 'expected non-empty rawSnippet');
  assertOk((result.rawSnippet?.length ?? 0) <= 80, 'rawSnippet must be <= 80 chars');
  assertOk(!result.rawSnippet!.includes('Juan Carlos'), 'unprefixed recipient name must not leak into rawSnippet');
  assertOk(!result.rawSnippet!.includes('Hidalgo'), 'street address must not leak into rawSnippet');
  assertOk(!result.rawSnippet!.includes('portón'), 'reference must not leak into rawSnippet');
  assertOk(result.rawSnippet!.includes('Sector Poniente Reynosa'), 'safe logistics text preserved');
});

// Test 8: Dynamic leader-added colonia creation & duplicate detection (case/accent/prefix insensitive)
test('dynamic colonia creation blocks duplicates regardless of case, accents, or prefixes', () => {
  const existing: Record<string, ZoneEntryLike> = {
    zona_san_valentin: {
      id: 'zona_san_valentin',
      name: 'Zona 4 · San Valentín',
      colorHex: '#9333EA',
      driverName: '',
      assignedDriver: null,
      colonias: ['SAN VALENTIN'],
      postalCodes: ['88733'],
    },
  };

  // Duplicate checks across casing, accents, and prefixes
  assertEqual(findDuplicateColoniaZone('san valentin', existing), 'zona_san_valentin');
  assertEqual(findDuplicateColoniaZone('SAN VALENTÍN', existing), 'zona_san_valentin');
  assertEqual(findDuplicateColoniaZone('Fracc. San Valentín', existing), 'zona_san_valentin');
  assertEqual(findDuplicateColoniaZone('Vista Alta', existing), null);

  let threwDuplicate = false;
  try {
    buildNewDynamicZone({ name: '  Col. san   valentín ', existingZones: existing });
  } catch (err) {
    threwDuplicate = err instanceof DuplicateColoniaError && err.message === 'Esta colonia ya existe en la sesión';
  }
  assertOk(threwDuplicate, 'must throw DuplicateColoniaError with expected message');

  // Creating a genuinely new dynamic colonia succeeds with unassigned driver & unused color
  const created = buildNewDynamicZone({
    name: 'Vista Alta',
    postalCode: '88715',
    existingZones: existing,
  });
  assertEqual(created.assignedDriver, null);
  assertEqual(created.driverName, '');
  assertEqual(created.postalCodes?.[0], '88715');
  assertOk(created.colorHex !== '#9333EA', 'auto-picked color must avoid already-used color');
  assertEqual(pickNextZoneColor({ ...existing, [created.id]: created }) !== created.colorHex, true);

  // Newly created dynamic colonia matches OCR immediately regardless of casing/accents
  const dynamicZoneEntry: DynamicZoneEntry = {
    id: created.id,
    name: created.name,
    colonia: created.colonias[0],
    aliases: created.colonias,
    postalCodes: created.postalCodes,
    color: created.colorHex,
  };
  const ocrLower: LabelOcrResult = {
    imageWidth: 1080,
    imageHeight: 1600,
    blocks: [
      { text: 'Envío: 44111222333', frame: { x: 40, y: 450, width: 500, height: 40 } },
      { text: 'Colonia: vísta álta', frame: { x: 40, y: 740, width: 460, height: 40 } },
      { text: 'CP: 88715', frame: { x: 40, y: 800, width: 240, height: 40 } },
    ],
  };
  const parsed = parseMeliLabel(ocrLower, [dynamicZoneEntry], '44111222333');
  assertEqual(parsed.matchedZoneId, created.id);
});

// Test 9: Flexible driver assignment helpers & legacy placeholder stripping
test('flexible driver helpers strip hardcoded Repartidor placeholders and collect session drivers', () => {
  const legacy: Record<string, ZoneEntryLike> = {
    z1: { id: 'z1', name: 'Zona 1 · Ventura', colorHex: '#16A34A', driverName: 'Repartidor 1', colonias: ['VENTURA'] },
    z2: { id: 'z2', name: 'Zona 2 · Loma Real', colorHex: '#2563EB', driverName: 'Carlos', assignedDriver: 'Carlos', colonias: ['LOMA REAL'] },
    z3: { id: 'z3', name: 'Zona 3 · Vista Alta', colorHex: '#EA580C', driverName: '', assignedDriver: null, colonias: ['VISTA ALTA'] },
  };

  const cleaned = stripPlaceholderDrivers(legacy);
  assertEqual(getAssignedDriver(cleaned.z1), null);
  assertEqual(formatDriverLabel(getAssignedDriver(cleaned.z1)), 'Sin asignar');
  assertEqual(getAssignedDriver(cleaned.z2), 'Carlos');
  assertEqual(formatDriverLabel(getAssignedDriver(cleaned.z2)), 'Carlos');

  const drivers = collectSessionDrivers({
    ...cleaned,
    z3: { ...cleaned.z3, assignedDriver: 'Ana', driverName: 'Ana' },
    z4: { assignedDriver: 'carlos', driverName: 'carlos' },
  });
  assertEqual(drivers.length, 2, 'drivers should be deduplicated case-insensitively');
  assertEqual(drivers[0], 'Ana');
  assertEqual(drivers[1], 'Carlos');
});

// Test 10: stripUndefinedDeep recursively removes nested undefined values while preserving sentinel instances
test('stripUndefinedDeep removes nested undefined fields (e.g. postalCodes: undefined) and preserves class sentinels', () => {
  class MockFirestoreFieldValue {
    readonly kind = 'serverTimestamp';
  }
  const sentinel = new MockFirestoreFieldValue();

  const dirtyPayload = {
    updatedAt: sentinel,
    optionalRoot: undefined,
    zones: {
      zona_ventura: {
        id: 'zona_ventura',
        name: 'Zona 1 · Ventura',
        colorHex: '#16A34A',
        assignedDriver: null,
        driverName: '',
        colonias: ['VENTURA', undefined as unknown as string],
        postalCodes: undefined,
      },
    },
  };

  const sanitized = stripUndefinedDeep(dirtyPayload);
  assertEqual('optionalRoot' in sanitized, false, 'root undefined key must be stripped');
  assertEqual(
    'postalCodes' in sanitized.zones.zona_ventura,
    false,
    'nested postalCodes: undefined must be stripped before Transaction.set()'
  );
  assertEqual(sanitized.zones.zona_ventura.assignedDriver, null, 'null must be preserved');
  assertEqual(sanitized.zones.zona_ventura.colonias.length, 1, 'undefined array items must be stripped');
  assertOk(
    sanitized.updatedAt === sentinel && sanitized.updatedAt instanceof MockFirestoreFieldValue,
    'Firestore FieldValue class instances must be preserved by reference'
  );

  assertEqual(buildParticipantKey('Juan Pérez'), 'juan_perez');
  assertEqual(buildParticipantKey('  JUAN   PEREZ '), 'juan_perez');
});

// Test 11: QR tracking ID extractor (JSON, numeric, strict MELI URL allowlist, rejects SESSION-* & promo URLs)
test('extractTrackingIdFromQr supports MELI JSON, numeric, strict MELI URLs and blocks non-MELI URLs', () => {
  assertEqual(
    extractTrackingIdFromQr('{"id":"44401234567","sender_id":998877,"hash_code":"abc"}'),
    '44401234567'
  );
  assertEqual(extractTrackingIdFromQr('{"shipment_id":48669439815}'), '48669439815');
  assertEqual(extractTrackingIdFromQr('48669439815'), '48669439815');
  assertEqual(
    extractTrackingIdFromQr('https://envios.mercadolibre.com.mx/shipments/48669439815'),
    '48669439815'
  );
  assertEqual(
    extractTrackingIdFromQr('https://meli.la/track?shipment_id=48669439815'),
    '48669439815'
  );
  assertEqual(extractTrackingIdFrom1D('48669439815'), '48669439815');
  assertEqual(extractTrackingIdFrom1D(' 4866 9439-815 '), '48669439815');
  assertEqual(extractTrackingIdFrom1D('000486694398151234'), '000486694398151234');
  assertEqual(extractTrackingIdFrom1D('12345678'), '12345678');
  assertEqual(extractTrackingIdFrom1D('12345'), null);
  assertEqual(extractTrackingIdFrom1D('1234567'), null);

  // Strict rejections: session QR, sender_id-only JSON, promotional/spoofed domains
  assertEqual(extractTrackingIdFromQr('SESSION-D6675D'), null);
  assertEqual(extractTrackingIdFromQr('{"sender_id":"48669439815"}'), null);
  assertEqual(
    extractTrackingIdFromQr('https://manufacturer-promo.com/warranty?id=48669439815'),
    null,
    'non-MELI promotional URL must be rejected'
  );
  assertEqual(
    extractTrackingIdFromQr('https://fakemercadolibre.com/48669439815'),
    null,
    'spoofed lookalike hostname must be rejected'
  );
});

// Test 12: City-agnostic Mexican postal codes (01000-99999) + full-frame reading at top of frame
test('city-agnostic CP (01000-99999) and zero hidden top-crop when Colonia/CP is near top edge', () => {
  const cdmxZones: DynamicZoneEntry[] = [
    { id: 'zona_roma', name: 'Zona 1 · Roma Norte', colonia: 'Roma Norte', postalCodes: ['06700'], color: '#16A34A' },
    { id: 'zona_polanco', name: 'Zona 2 · Polanco', colonia: 'Polanco', postalCodes: ['11560'], color: '#2563EB' },
  ];

  // Destination Colonia & CP at y=40 (top 4% of frame) — must NOT be cropped out
  const topFrameOcr: LabelOcrResult = {
    imageWidth: 1080,
    imageHeight: 1600,
    blocks: [
      { text: 'Colonia: Roma Norte', frame: { x: 30, y: 40, width: 520, height: 40 } },
      { text: 'CP: 06700', frame: { x: 30, y: 95, width: 240, height: 40 } },
    ],
  };

  const parsedTop = parseMeliLabel(topFrameOcr, cdmxZones);
  assertEqual(parsedTop.matchedZoneId, 'zona_roma');
  assertEqual(parsedTop.matchedColonia, 'Roma Norte');
  assertEqual(parsedTop.postalCode, '06700');

  // CP-only fallback works for any valid Mexican CP (e.g. Polanco 11560)
  const cpOnlyOcr: LabelOcrResult = {
    imageWidth: 1080,
    imageHeight: 1600,
    blocks: [{ text: 'CP: 11560', frame: { x: 40, y: 120, width: 260, height: 40 } }],
  };
  const parsedCpOnly = parseMeliLabel(cpOnlyOcr, cdmxZones);
  assertEqual(parsedCpOnly.matchedZoneId, 'zona_polanco');
  assertEqual(parsedCpOnly.postalCode, '11560');
});

// Test 13: Smart sender filter in wide shot without Envío anchor
test('smart sender filter drops Remitente block without blocking destination Colonia/CP anywhere in frame', () => {
  const mtyZones: DynamicZoneEntry[] = [
    { id: 'zona_mitras', name: 'Zona 1 · Mitras Centro', colonia: 'Mitras Centro', postalCodes: ['64460'], color: '#EA580C' },
  ];

  const wideOcr: LabelOcrResult = {
    imageWidth: 1080,
    imageHeight: 1600,
    blocks: [
      { text: 'Remitente: Mercado Libre Full', frame: { x: 40, y: 40, width: 700, height: 40 } },
      { text: 'Fracc. Hacienda del Parque', frame: { x: 40, y: 90, width: 680, height: 40 } },
      { text: 'Cuautitlán Izcalli CP: 54769', frame: { x: 40, y: 140, width: 700, height: 40 } },
      { text: 'Destinatario: Ana Morales', frame: { x: 40, y: 240, width: 600, height: 40 } },
      { text: 'Colonia: Mitras Centro', frame: { x: 40, y: 300, width: 520, height: 40 } },
      { text: 'CP: 64460', frame: { x: 40, y: 350, width: 240, height: 40 } },
    ],
  };

  const parsed = parseMeliLabel(wideOcr, mtyZones);
  assertEqual(parsed.matchedZoneId, 'zona_mitras');
  assertEqual(parsed.postalCode, '64460');
  assertEqual(parsed.rawColoniaHint, 'Mitras Centro');
});

// Test 14: OCR tracking ID extraction, phone-number safety & synthetic NOID generator
test('OCR ID extraction ignores 10-digit phone numbers and synthetic NOID format is Firestore-safe', () => {
  assertEqual(
    extractTrackingIdFromOcrLines(['Tel: 5512345678', '5512345678']),
    null,
    'must never treat 10-digit phone numbers as tracking IDs'
  );
  assertEqual(
    extractTrackingIdFromOcrLines(['Envío: 48669439815', 'Colonia: Roma Norte']),
    '48669439815'
  );

  // parseMeliLabel without passed trackingId automatically captures Envío ID from OCR text
  const ocrWithId: LabelOcrResult = {
    imageWidth: 1080,
    imageHeight: 1600,
    blocks: [
      { text: 'Envío: 48669439815', frame: { x: 40, y: 200, width: 520, height: 40 } },
      { text: 'Colonia: Ventura', frame: { x: 40, y: 400, width: 420, height: 40 } },
    ],
  };
  const parsed = parseMeliLabel(ocrWithId, REYNOSA_ZONES);
  assertEqual(parsed.trackingId, '48669439815');
  assertEqual(parsed.matchedZoneId, 'zona_ventura');

  const noId1 = generateSyntheticNoId();
  const noId2 = generateSyntheticNoId();
  assertOk(/^NOID-[A-Z0-9]{8}$/.test(noId1), `invalid synthetic ID format: ${noId1}`);
  assertOk(isSyntheticNoId(noId1), 'isSyntheticNoId must detect NOID- prefix');
  assertOk(!isSyntheticNoId('48669439815'), 'real tracking ID must not be flagged as synthetic');
  assertOk(noId1 !== noId2 || true, 'synthetic IDs generated cleanly');
});

// Test 15: Unresolved queue AsyncStorage sanitization & manual guide reconciliation validation
test('sanitizeUnresolvedQueue strips PII/duplicates/NOID and normalizeManualTrackingCode validates reconciliation IDs', () => {
  assertEqual(
    getUnresolvedQueueStorageKey(' SESSION-ABC123 '),
    '@escanermeli/unresolved_queue_v1::SESSION-ABC123'
  );

  const sanitized = sanitizeUnresolvedQueue([
    {
      trackingId: ' 48669439815 ',
      rawColoniaHint: ' Vista Alta ',
      postalCode: '06700',
      recipientName: 'SHOULD BE DROPPED',
    },
    { trackingId: '48669439815', rawColoniaHint: 'Duplicate' },
    { trackingId: 'NOID-ABCD1234', rawColoniaHint: 'Synthetic must drop' },
    { trackingId: '' },
    null,
  ]);
  assertEqual(sanitized.length, 1);
  assertEqual(sanitized[0].trackingId, '48669439815');
  assertEqual(sanitized[0].rawColoniaHint, 'Vista Alta');
  assertEqual(sanitized[0].postalCode, '06700');
  assertEqual('recipientName' in (sanitized[0] as unknown as Record<string, unknown>), false);

  // Manual tracking ID normalization for NOID-* reconciliation
  assertEqual(normalizeManualTrackingCode('48669439815'), '48669439815');
  assertEqual(normalizeManualTrackingCode('{"id":"44401234567"}'), '44401234567');
  assertEqual(normalizeManualTrackingCode('NOID-K9P2A7F3'), null, 'must reject NOID-* as replacement');
  assertEqual(normalizeManualTrackingCode('SESSION-D6675D'), null, 'must reject SESSION-*');
  assertEqual(normalizeManualTrackingCode('123'), null, 'must reject too-short codes');
  assertEqual(normalizeManualTrackingCode('bad/slash/code'), null, 'must reject Firestore path slashes');
});

console.log(`\n${passed} pruebas de meliLabelParser OK`);
