import { initializeApp } from 'firebase/app';
import { getFirestore } from 'firebase/firestore';

// Direct dot-notation access is required so Expo Metro statically inlines EXPO_PUBLIC_* values.
const envConfig = {
  EXPO_PUBLIC_FIREBASE_API_KEY: process.env.EXPO_PUBLIC_FIREBASE_API_KEY,
  EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN: process.env.EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN,
  EXPO_PUBLIC_FIREBASE_PROJECT_ID: process.env.EXPO_PUBLIC_FIREBASE_PROJECT_ID,
  EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET: process.env.EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET,
  EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID: process.env.EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
  EXPO_PUBLIC_FIREBASE_APP_ID: process.env.EXPO_PUBLIC_FIREBASE_APP_ID,
};

const missingKeys = Object.entries(envConfig)
  .filter(([, value]) => !value || !value.trim())
  .map(([key]) => key);

if (missingKeys.length > 0) {
  throw new Error(
    `Missing required Firebase environment variables: ${missingKeys.join(', ')}. ` +
      'Copy .env.example to .env and fill in your Firebase project credentials.'
  );
}

const firebaseConfig = {
  apiKey: envConfig.EXPO_PUBLIC_FIREBASE_API_KEY!,
  authDomain: envConfig.EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN!,
  projectId: envConfig.EXPO_PUBLIC_FIREBASE_PROJECT_ID!,
  storageBucket: envConfig.EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET!,
  messagingSenderId: envConfig.EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID!,
  appId: envConfig.EXPO_PUBLIC_FIREBASE_APP_ID!,
};

const app = initializeApp(firebaseConfig);
const db = getFirestore(app);

export { db };
