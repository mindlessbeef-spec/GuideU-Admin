import { addDoc, collection, db, serverTimestamp } from "./firebase-config.js";

async function testFirestoreConnection() {
  try {
    const document = await addDoc(collection(db, "connection_test"), {
      message: "GuideU Firebase connection successful!",
      status: "working",
      createdAt: serverTimestamp()
    });

    console.log("Firestore test document saved successfully.");
    console.log("Generated document ID:", document.id);
  } catch (error) {
    console.error("Firestore test write failed.", {
      code: error.code,
      message: error.message
    });
  }
}

testFirestoreConnection();
