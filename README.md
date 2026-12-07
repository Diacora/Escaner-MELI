# EscanerMeli

**Offline-first Android logistics classification app** built with React Native (Expo SDK 57), a custom Kotlin ML Kit OCR module, and Firebase Firestore for high-volume last-mile package sorting by neighborhood (*colonia*) and driver assignment.

Designed for last-mile delivery depots operating under unreliable warehouse connectivity, EscanerMeli combines instant 1D barcode scanning with on-demand, 100% offline label OCR, spatial sender-noise filtering, privacy-by-design data handling, and real-time multi-operator session coordination.

---

## Why I built it

I built Escaner Meli for a Mercado Libre delivery agency in Reynosa that handles around 300 packages per day with a small team of drivers. The daily problem was sorting packages by neighborhood and driver quickly, even with weak connectivity.

The app scans package labels offline, extracts the delivery area, prevents duplicate scans, and syncs team sessions through Firestore when connection is available. I designed it to avoid storing personal data such as names, phone numbers, or full addresses.

## Current limitations

This is an internal pilot. The current Firestore rules are intentionally simple for pilot use and do not yet include per-agency authentication. Before production use with real operational data, the next step is Firebase Auth with per-agency rules.

I used AI coding tools during development, but I directed the product decisions, tested the scanner with real package labels, reviewed the generated code, and fixed the behavior based on field use.

## Core Architecture & Engineering Highlights

```mermaid
flowchart LR
    Cam["VisionCamera\nuseCodeScanner"] -->|"Return / Lookup Mode\n(1D Barcode Only, 0ms OCR)"| Action["Direct Return /\nLookup Handler"]
    Cam -->|"Sort Mode\n(Dual-Anchor: 1D + QR\nor 700ms Fallback)"| Snap["takeSnapshot(quality: 90)"]
    Snap --> MLKit["Kotlin Expo Module\nmodules/label-scanner\n(Bundled ML Kit 16.0.1)"]
    MLKit --> Parser["Spatial Label Parser\nparseMeliLabel()"]
    Parser -->|"Matched Zone"| Outbox["Optimistic Outbox\nuseScanOutbox\n(AsyncStorage + <1ms Set)"]
    Parser -->|"Unresolved"| Modal["UnresolvedPackageModal\n(Manual Zone / Por Revisar)"]
    Modal --> Outbox
    Outbox -->|"Atomic runTransaction()\n+ stripUndefinedDeep"| FS["Firebase Firestore\n(sessions/{id}/packages)"]
```

### 1. Dual-Anchor Hybrid Scanner (`Sort` vs. `Return`)
- **Zero-Worklet Native Stability:** Rather than running continuous frame processors over `react-native-worklets-core` (prone to native crashes on React Native 0.86 New Architecture), scanning is split into VisionCamera's native `useCodeScanner` (`code-128`, `code-39`, `ean-13`, `itf`, `qr`) paired with on-demand preview snapshots (`takeSnapshot({ quality: 90 })`) via `androidPreviewViewType="texture-view"`.
- **Dual-Anchor Trigger (`src/scanner/useMeliScanner.ts`):**
  - **Sort mode:** Fires snapshot OCR immediately when both a valid 10–15 digit 1D tracking barcode and the shipping label's QR code appear in frame (ignoring `SESSION-*` join QRs). If only the 1D barcode is visible, a `700 ms` fallback timer (or tap-to-capture) triggers OCR. Unresolved reads perform one automatic `250 ms` retry before opening `UnresolvedPackageModal`. Known session duplicates short-circuit before taking a snapshot.
  - **Return & Quick Lookup modes:** Act immediately on the 1D barcode with **zero snapshot or OCR latency**.
- **100% Offline Bundled Kotlin OCR (`modules/label-scanner`):** Custom Expo native module (`LabelScannerModule.kt`) exposing `recognizeLabelText(imageUri, deleteAfterRead)`. Bundles `com.google.mlkit:text-recognition:16.0.1` directly in the APK so OCR works completely offline on first launch without waiting for Play Services model downloads. Temporary snapshot files are deleted inside ML Kit's `addOnCompleteListener` `finally` block only after recognition completes.
- **Tactile & Visual Warehouse Feedback (`src/utils/scanFeedback.ts`):** High-contrast color-coded full-screen zone flashes and distinct haptic patterns (light impact on valid sort; harsh double-buzz on duplicates, sync conflicts, or errors).

### 2. Spatial Label Parser & Privacy-by-Design
- **Spatial Top-Crop Filtering (`src/scanner/meliLabelParser.ts`):** Shipping labels frequently contain fulfillment-center origin addresses at the top (*Cuautitlán Izcalli*, *San Martín Obispo*, *Parque Industrial*, `54769`). The parser locates `ENVÍO` or the scanned tracking ID to compute a dynamic Y-axis cutoff (defaulting to the top `38%` of image height), discarding sender regions before extracting destination signals.
- **Fault-Tolerant Normalization (`utils/coloniaNormalizer.ts`):** Strips common Mexican neighborhood prefixes (*Col.*, *Fracc.*, *Ampl.*, *Priv.*, etc.), repairs thermal-printer OCR digit-to-letter substitutions (`0→O`, `1→I`, `5→S`, `8→B`, `6→G`, `2→Z`), and performs case/accent-insensitive fuzzy matching (`0.82` auto-match threshold) with unique Reynosa postal code (`88xxx`) fallback.
- **Strict PII Exclusion:** Recipient names, phone numbers, street addresses (`Domicilio`, `Calle`, `Av.`), and delivery notes (`Referencia`) are stripped at parse time and **never persisted** to Firestore or AsyncStorage. Only logistics fields (`trackingId`, normalized `colonia`, `cp`, `zoneId`, `assignedTo`, `status`, timestamps, and operator metadata) are stored. When a label cannot be resolved, at most an 80-character PII-stripped `rawSnippet` is surfaced in-memory to assist manual classification.

### 3. Offline-First Sync & Atomic Firestore State
- **Persistent Dual Outbox (`src/hooks/useScanOutbox.ts`):** Scans (`@escanermeli/scan_outbox_v1`) and post-hoc zone reassignments (`@escanermeli/reassign_outbox_v1`) are queued in `AsyncStorage` with serialized write chaining. Local duplicate detection runs synchronously in `< 1 ms` against an in-memory union of remote snapshot codes, pending local outbox items, and recently synced codes.
- **Resilient Drain & Conflict Handling:** Automatically drains with exponential backoff (`1.5 s` up to `30 s`), foreground `AppState` resume triggers, and reconnect callbacks. Cross-device offline duplicate races are caught via `DuplicatePackageError`, dequeued cleanly, and surfaced in a non-blocking conflict banner.
- **Live Reachability Monitoring (`src/hooks/useNetworkStatus.ts`):** Actively probes `clients3.google.com/generate_204` (with fallback to `firestore.googleapis.com`) using `HEAD` + `AbortController` timeouts to power the live `Online` / `Offline` header pill and trigger immediate outbox flushes upon reconnection.
- **Atomic Transactions & Schema Rules (`src/services/firestoreService.ts`, `firestore.rules`):** Every package creation, return, `needs_review` resolution, and zone transfer executes inside Firestore `runTransaction()` to keep parent `sessions/{sessionId}` aggregate counters (`counts.total`, `counts.returned`, `counts.needsReview`, `counts.byZone`, `counts.byOperator`) atomically consistent. A recursive `stripUndefinedDeep` sanitizer prevents Firestore serialization crashes while preserving `FieldValue` sentinels (`serverTimestamp()`, `increment()`, `arrayUnion()`). `firestore.rules` enforces immutable package identity (`code`, `scannedBy`, `scannedAt`), strict field whitelists (`hasOnly`), and `allow delete: if false` across all collections.

### 4. Real-Time Team Coordination
- **Multi-Device QR Session Join:** A session leader creates a session (`SESSION-*`) and displays an in-app QR code (`react-native-qrcode-svg`); operators scan it to join the shared session and sync the live zone catalog.
- **Leader-Only Dynamic Colonias (`1 Zone = 1 Colonia`):** Leaders can add new colonias on the fly from `ManagerDashboard` (or 1-tap directly from a `Por Revisar` package's `rawColoniaHint`), automatically assigning high-contrast colors from `HIGH_CONTRAST_ZONE_PALETTE` and caching the catalog per session in `AsyncStorage`.
- **1-Tap Participant Driver Assignment & Live Roster:** Drivers are assigned directly from active session participants (`participants` map), and any team member can open the slide-in `TeamRosterDrawer` to view live roles and per-operator scan counts.
- **Manager Dashboard & Session History (`src/components/ManagerDashboard.tsx`, `src/components/SessionHistoryView.tsx`):** Single-document live subscription to `sessions/{sessionId}` for low-read progress tracking against `expectedCount`, a client-sorted `Por Revisar` resolution queue (requiring zero composite Firestore indexes), and a searchable 30-session history view supporting offline-capable zone reassignment with full `transferLog` auditing.

---

## Tech Stack

| Layer | Technology |
| :--- | :--- |
| **Framework & Runtime** | React Native `0.86.3`, React `19.2.3`, Expo SDK `~57.0.24`, TypeScript `~6.0.3` |
| **Camera & Barcode** | `react-native-vision-camera` `^4.7.3` (`useCodeScanner` + `takeSnapshot`, Frame Processors disabled) |
| **Native Offline OCR** | Custom Kotlin Expo Module (`modules/label-scanner`) + bundled `com.google.mlkit:text-recognition:16.0.1` |
| **Backend & Realtime DB** | Firebase JS SDK `^12.19.0` (Cloud Firestore transactions, real-time `onSnapshot`, strict `firestore.rules`) |
| **Offline Persistence** | `@react-native-async-storage/async-storage` `2.2.0` (outbox queues, active session & zone catalog caches) |
| **UX & Utilities** | `expo-haptics`, `react-native-qrcode-svg`, `react-native-svg`, `react-native-uuid`, `patch-package` |
| **Testing & Builds** | Node native test scripts (`--experimental-strip-types`), EAS Build (`development` & `preview` Android APKs) |

---

## Project Structure

```text
EscanerMeli/
├── App.tsx                              # Root app: login/QR join, Scanner/Panel/History tabs, camera & HUD
├── firebaseConfig.ts                    # Env-driven Firebase initialization with startup validation guard
├── firestore.rules                      # Schema-validated Firestore security rules (no deletes, immutable IDs)
├── app.json                             # Expo config (VisionCamera codeScanner enabled, frameProcessors disabled)
├── eas.json                             # EAS Build profiles (development & preview internal Android APKs)
├── .env.example                         # Required EXPO_PUBLIC_FIREBASE_* variable template
├── data/
│   └── catalogo_colonias.json           # Seed neighborhood & postal code catalog
├── docs/
│   └── screenshots/                     # Device screenshots embedded in README.md
├── modules/
│   └── label-scanner/                   # Custom native Expo module for 100% offline ML Kit OCR
│       ├── expo-module.config.json
│       ├── android/
│       │   ├── build.gradle             # Bundles com.google.mlkit:text-recognition:16.0.1
│       │   └── src/main/java/expo/modules/labelscanner/
│       │       └── LabelScannerModule.kt
│       └── src/
│           ├── LabelScannerModule.ts    # TypeScript bridge -> recognizeLabelText(imageUri, deleteAfterRead)
│           ├── LabelScannerModule.web.ts
│           └── LabelScanner.types.ts
├── src/
│   ├── scanner/
│   │   ├── useMeliScanner.ts            # Dual-anchor code scanner, 700ms fallback, retry & mode routing
│   │   ├── meliLabelParser.ts           # Spatial top-crop parser, sender/PII stripping & zone matching
│   │   ├── zoneCatalogUtils.ts          # Dynamic 1-colonia zones, palette picker & stripUndefinedDeep
│   │   ├── UnresolvedPackageModal.tsx   # Fallback manual classification & CP-prioritized zone picker
│   │   ├── types.ts                     # Zero-PII ParsedMeliLabel & DynamicZoneEntry types
│   │   └── __tests__/
│   │       └── meliLabelParser.test.ts  # 10 unit tests for spatial parsing, PII stripping & dynamic matching
│   ├── services/
│   │   └── firestoreService.ts          # Atomic Firestore transactions, live subscriptions & session caches
│   ├── hooks/
│   │   ├── useScanOutbox.ts             # AsyncStorage scan & reassignment outboxes + <1ms dedup Set
│   │   └── useNetworkStatus.ts          # Active HTTP HEAD reachability monitor & reconnect trigger
│   ├── components/
│   │   ├── ManagerDashboard.tsx         # Live session summary, expected count, dynamic zones & Por Revisar
│   │   ├── SessionHistoryView.tsx       # Recent 30 sessions browser, package search & zone reassignment
│   │   └── TeamRosterDrawer.tsx         # Animated left-side drawer with active participants & scan counts
│   ├── utils/
│   │   └── scanFeedback.ts              # Color-coded flash timings & platform haptic feedback
│   └── theme/
│       └── colors.ts                    # Shared color tokens
├── utils/
│   ├── coloniaNormalizer.ts             # Prefix stripping, OCR typo repair & fuzzy colonia matching
│   ├── frameEvaluator.ts                # Legacy frame evaluation utilities
│   └── labelParser.ts                   # Base label parsing helpers
├── scripts/
│   ├── test-normalizer.ts               # 21 unit tests for ColoniaNormalizer
│   └── ts-resolve.mjs                   # Node ESM TypeScript loader helper for test execution
└── patches/
    └── react-native-vision-camera+4.7.3.patch
```

---

## Local Setup, Environment Variables & Commands

### Prerequisites
- **Node.js 22+** (required for running unit tests via `node --experimental-strip-types`)
- **Android physical device** (camera barcode scanning and bundled ML Kit OCR require a real device with an installed Development Build APK)
- **Firebase project** with Cloud Firestore enabled
- **EAS CLI** (`npm install -g eas-cli`) for building Android APKs

### 1. Clone & Configure Environment Variables
Copy the template file and fill in your Firebase project credentials:

```bash
cp .env.example .env
```

`.env` variables (statically inlined by Expo Metro; `firebaseConfig.ts` throws a descriptive startup error if any are missing):

```env
EXPO_PUBLIC_FIREBASE_API_KEY=your_firebase_api_key_here
EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN=your_project_id.firebaseapp.com
EXPO_PUBLIC_FIREBASE_PROJECT_ID=your_project_id
EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET=your_project_id.firebasestorage.app
EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID=your_messaging_sender_id
EXPO_PUBLIC_FIREBASE_APP_ID=your_firebase_app_id
```

Deploy the Firestore security rules to your Firebase project:

```bash
firebase deploy --only firestore:rules
```

### 2. Install Dependencies

```bash
npm install
```

*(Runs `patch-package` automatically via `postinstall` to apply the VisionCamera patch.)*

### 3. Type Check & Run Unit Tests

Run static TypeScript verification:

```bash
npx tsc --noEmit
```

Run the full unit test suite (**31 tests total**: 21 normalizer tests + 10 spatial label parser & PII-stripping tests):

```bash
npm test
```

Individual test suites:

```bash
npm run test:normalizer
npm run test:parser
```

### 4. Build Android APK (EAS Build)

Because `modules/label-scanner` includes custom Kotlin code and bundled ML Kit native binaries, Expo Go is not supported—install a custom Dev Client or standalone preview APK:

```bash
# Development Client APK (connects to local Metro bundler for hot reload)
eas build --platform android --profile development

# Standalone internal preview APK
eas build --platform android --profile preview
```

### 5. Start Metro Dev Server

With the `development` APK installed on your Android device:

```bash
npx expo start --dev-client --tunnel
```

---

## Screenshots

| Live Manager Dashboard (`Panel`) | Multi-Device QR Join (`QR de Sesión`) |
| :---: | :---: |
| <img src="./docs/screenshots/manager-dashboard.jpg" width="260" alt="Live Manager Dashboard showing real-time counters, expected target, and color-coded colonia zones" /> | <img src="./docs/screenshots/session-qr.jpg" width="260" alt="Session QR modal for joining operators to an active session" /> |
| Live counters (`Escaneados`, `Activos`, `Devueltos`, `Revisión`), expected target, `Online` status pill, color-coded `1 Zone = 1 Colonia` breakdown with `+ Agregar colonia`, driver assignment, and `Por Revisar` queue. | Leader-generated session QR modal (`SESSION-D6675D`) allowing operators on other devices to join the active sorting session in one scan. |

| Live Team Roster Drawer (`Equipo en Sesión`) | Session History (`Historial de Sesiones`) |
| :---: | :---: |
| <img src="./docs/screenshots/team-roster-drawer.jpg" width="260" alt="Slide-in Team Roster Drawer showing active session members, role badges, and scan counts" /> | <img src="./docs/screenshots/session-history.jpg" width="260" alt="Session History tab displaying the last 30 sessions with status badges and package counts" /> |
| Animated left-side drawer displaying active session participants, role badges (`Líder` / operator), and live per-operator package counts. | Browse the latest 30 sessions with open/closed status badges, timestamps, scanned vs. expected totals, returned counts, and drill-down package reassignment. |

<!--
Optional live scanner capture or demo GIF:
![Live Scanner Demo](./docs/screenshots/scanner.gif)
-->

---

## License

This project is licensed under the MIT License — see [LICENSE](./LICENSE) for details.
