import { initializeApp } from "firebase/app";
import { 
  initializeFirestore, 
  persistentLocalCache, 
  persistentMultipleTabManager,
  collection, 
  doc, 
  setDoc, 
  getDoc, 
  onSnapshot 
} from "firebase/firestore";

// 1. Your Firebase Configuration (matching Project: HanziFlashcard)
const firebaseConfig = {
  projectId: "hanziflashcard-6c3a3",
  authDomain: "hanziflashcard-6c3a3.firebaseapp.com",
  // Note: Add your apiKey, appId, etc., here from your console settings
};

// 2. Initialize Firebase App
const app = initializeApp(firebaseConfig);

// 3. Initialize Firestore with Offline Persistence enabled
export const db = initializeFirestore(app, {
  localCache: persistentLocalCache({
    tabManager: persistentMultipleTabManager() // Handles multiple open tabs seamlessly
  })
});

/**
 * Saves a flashcard securely under the user's ID to match your Security Rules
 */
export async function saveUserFlashcard(
  userId: string, 
  cardId: string, 
  hanzi: string, 
  pinyin: string, 
  english: string
) {
  try {
    const cardRef = doc(db, "users", userId, "flashcards", cardId);
    await setDoc(cardRef, { hanzi, pinyin, english });
    console.log("Flashcard saved successfully!");
  } catch (error) {
    console.error("Error writing document: ", error);
  }
}

/**
 * Retrieves a single flashcard (works offline automatically)
 */
export async function getUserFlashcard(userId: string, cardId: string) {
  try {
    const cardRef = doc(db, "users", userId, "flashcards", cardId);
    const docSnap = await getDoc(cardRef);
    return docSnap.exists() ? docSnap.data() : null;
  } catch (error) {
    console.error("Error reading document: ", error);
    return null;
  }
}

/**
 * Subscribes to the user's flashcards collection in real-time
 * Returns an unsubscribe function to stop the listener.
 */
export function subscribeToUserFlashcards(
  userId: string, 
  onUpdate: (cards: any[]) => void
) {
  const flashcardsRef = collection(db, "users", userId, "flashcards");

  const unsubscribe = onSnapshot(
    flashcardsRef, 
    (querySnapshot) => {
      const flashcards: any[] = [];
      querySnapshot.forEach((doc) => {
        flashcards.push({ id: doc.id, ...doc.data() });
      });
      onUpdate(flashcards);
    },
    (error) => {
      console.error("Error in real-time listener: ", error);
    }
  );

  return unsubscribe;
}
