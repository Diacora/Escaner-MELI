# EscanerMeli

EscanerMeli is an Android app that helps a delivery team sort Mercado Libre packages by neighborhood and driver.

It scans the barcode, reads the shipping label with offline OCR, and tells the operator where the package belongs. It works without internet, prevents duplicate scans, and syncs the team session through Firestore when the connection returns.

## Why I built it

I built it for a Mercado Libre delivery agency in Reynosa that handles around 300 packages per day. Sorting by hand is slow, and the warehouse connection is not always reliable.

The app does not store names, phone numbers, or full addresses. It only saves the logistics data needed to sort and track each package.

## What it does

- Scans barcodes and shipping labels offline
- Detects the delivery neighborhood and assigned driver
- Warns when a package was already scanned
- Lets the team join one session with a QR code
- Saves scans locally and syncs them later
- Shows live counts, history, and packages that need review

## Screenshots

| Scanner | Dashboard |
| --- | --- |
| ![Scanner screen](docs/screenshots/scanner.jpeg) | ![Manager dashboard](docs/screenshots/manager-dashboard.jpg) |

The scanner screen shows the active Sort mode, online status, package count, QR session button, flashlight and manual entry controls, and the real time scan history below the camera view.

| Join a session | Team |
| --- | --- |
| ![Session QR](docs/screenshots/session-qr.jpg) | ![Team roster](docs/screenshots/team-roster-drawer.jpg) |

| History |
| --- |
| ![Session history](docs/screenshots/session-history.jpg) |

## How it works

1. The operator scans a package label.
2. The app reads the barcode and the delivery neighborhood.
3. It checks if the package was already scanned.
4. It shows the zone and driver with color and vibration feedback.
5. If there is no connection, the scan stays saved on the phone.
6. When the connection returns, the app syncs the session with Firestore.

## Built with

- React Native and Expo
- TypeScript
- Kotlin and ML Kit for offline text recognition
- Firebase Firestore
- AsyncStorage for offline scans

## Run it locally

You need Node.js 22 or newer, an Android phone, a Firebase project with Firestore enabled, and EAS CLI.

```bash
cp .env.example .env
npm install
npx tsc --noEmit
npm test
eas build --platform android --profile development
npx expo start --dev-client --tunnel
```

Fill `.env` with your Firebase project values before running the app. Expo Go is not supported because the app includes a custom Kotlin module.

## Tests

The project includes tests for neighborhood name cleanup and shipping label reading.

```bash
npm test
```

## Current status

This is an internal pilot. The next security step is Firebase Auth with access limited to each agency.

I used AI coding tools during development. I directed the product decisions, tested the scanner with real package labels, reviewed the code, and fixed the behavior based on field use.
