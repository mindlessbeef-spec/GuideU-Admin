import {
  auth,
  collection,
  db,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch
} from "./firebase-config.js";

const ADMIN_UID = "oYJ7iSsUBnOQ22YoPGFzEzohQWg2";
const ACCOUNT_MANAGER_WORKER_URL = "https://guideu-account-manager.leo-francisco.workers.dev";
const CLOUDINARY_SIGNING_URL = "https://guideu-cloudinary-signer.leo-francisco.workers.dev/sign";
const CLOUDINARY_DELETE_URL = "https://guideu-cloudinary-signer.leo-francisco.workers.dev/delete";
const CLOUDINARY_CLOUD_NAME = "aru6zwlz";
const CLOUDINARY_UPLOAD_URL = "https://api.cloudinary.com/v1_1/aru6zwlz/image/upload";
const CLOUDINARY_UPLOAD_PRESET = "guideu_office_photos_signed";
const MAX_OFFICE_PHOTO_BYTES = 5 * 1024 * 1024;
const MAX_DELETES_PER_BATCH = 450;
const OFFICE_PHOTO_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const OFFICE_PHOTO_EXTENSIONS = /\.(jpe?g|png|webp)$/i;
const listeners = [];
let currentServices = [];
let currentOffices = [];
let currentNavigationSummaries = [];
let currentAppGeneral = {};
let currentAppMap = {};
let currentDevelopers = [];
let currentAboutSections = [];
let currentProfileSections = [];
let currentFeedback = [];
let ready = {
  services: false,
  offices: false,
  navigationSummaries: false,
  appGeneral: false,
  appMap: false,
  developers: false,
  feedback: false
};

function timestampToIso(value) {
  if (!value) return "";
  if (typeof value.toDate === "function") return value.toDate().toISOString();
  if (typeof value === "number" || /^\d+$/.test(String(value))) {
    const date = new Date(Number(value));
    return Number.isNaN(date.getTime()) ? "" : date.toISOString();
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function normalizeNavigationSummary(document) {
  const data = document.data();
  const officesVisited = Array.isArray(data.officesVisited)
    ? data.officesVisited.map(entry => {
      const visit = entry && typeof entry === "object" ? entry : {};
      return {
        officeId: typeof visit.officeId === "string" ? visit.officeId : "",
        officeName: typeof visit.officeName === "string"
          ? visit.officeName
          : typeof visit.name === "string" ? visit.name : "",
        arrivedAt: timestampToIso(visit.arrivedAt || visit.visitedAt || visit.startedAt),
        durationSeconds: visit.durationSeconds !== null
          && visit.durationSeconds !== undefined
          && Number.isFinite(Number(visit.durationSeconds))
          ? Number(visit.durationSeconds)
          : null
      };
    })
    : [];

  return {
    id: document.id,
    userId: typeof data.userId === "string" ? data.userId : "",
    userName: typeof data.userName === "string" ? data.userName : "",
    serviceName: typeof data.serviceName === "string"
      ? data.serviceName
      : typeof data.service === "string" ? data.service : "",
    status: typeof data.status === "string" ? data.status : "Unknown",
    startedAt: timestampToIso(data.startedAt || data.started),
    completedAt: timestampToIso(data.completedAt || data.completed),
    durationSeconds: data.durationSeconds !== null
      && data.durationSeconds !== undefined
      && Number.isFinite(Number(data.durationSeconds))
      ? Number(data.durationSeconds)
      : null,
    officesVisited
  };
}

function requireAdmin() {
  if (!auth.currentUser || auth.currentUser.uid !== ADMIN_UID) {
    const error = new Error(
      `Only the authorized GuideU administrator can change this data. ` +
      `Signed-in UID: ${auth.currentUser?.uid || "none"}.`
    );
    error.code = "guideu/admin-required";
    throw error;
  }
}

async function callAccountManager(endpoint, payload = {}) {
  requireAdmin();

  if (!ACCOUNT_MANAGER_WORKER_URL) {
    const error = new Error(
      "Deploy cloudflare-account-manager-worker.js, then set ACCOUNT_MANAGER_WORKER_URL in guideu-data.js to its workers.dev URL."
    );
    error.code = "account-manager/not-configured";
    throw error;
  }

  let workerUrl;
  try {
    workerUrl = new URL(ACCOUNT_MANAGER_WORKER_URL);
  } catch {
    const error = new Error("The account-manager Worker URL is invalid.");
    error.code = "account-manager/invalid-url";
    throw error;
  }
  if (workerUrl.protocol !== "https:" || workerUrl.pathname !== "/" || workerUrl.search || workerUrl.hash) {
    const error = new Error("The account-manager Worker URL must be an HTTPS origin without a path or query.");
    error.code = "account-manager/invalid-url";
    throw error;
  }

  let idToken;
  try {
    idToken = await auth.currentUser.getIdToken();
  } catch (cause) {
    const error = new Error(`Could not get the Firebase sign-in token: ${cause.message || cause}`);
    error.code = "auth/id-token-failed";
    throw error;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  let response;
  let result;
  try {
    response = await fetch(`${workerUrl.origin}${endpoint}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${idToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    const responseText = await response.text();
    try {
      result = JSON.parse(responseText);
    } catch {
      result = null;
    }
  } catch (cause) {
    if (cause.name === "AbortError") {
      const error = new Error("The account-manager Worker request timed out.");
      error.code = "account-manager/timeout";
      throw error;
    }
    if (cause instanceof TypeError) {
      const error = new Error("Could not reach the account-manager Worker. Check its URL and CORS settings.");
      error.code = "account-manager/network-error";
      throw error;
    }
    throw cause;
  } finally {
    clearTimeout(timeout);
  }

  if (!result || typeof result !== "object") {
    const error = new Error(`The account-manager Worker returned an invalid response (HTTP ${response.status}).`);
    error.code = "account-manager/invalid-response";
    throw error;
  }
  if (!response.ok) {
    const error = new Error(typeof result.error === "string" ? result.error : `Request failed with HTTP ${response.status}.`);
    error.code = `account-manager/http-${response.status}`;
    throw error;
  }

  return result;
}

export async function listFirebaseAuthUsers(pageToken) {
  const payload = { pageSize: 100 };
  if (pageToken) payload.pageToken = pageToken;
  const result = await callAccountManager("/users/list", payload);
  if (!Array.isArray(result.users)) {
    throw new Error("The account-manager Worker returned an invalid user list.");
  }
  return {
    users: result.users,
    nextPageToken: typeof result.nextPageToken === "string" ? result.nextPageToken : null
  };
}

export async function countFirebaseAuthUsers() {
  const result = await callAccountManager("/users/count");
  if (!Number.isInteger(result.count) || result.count < 0) {
    throw new Error("The account-manager Worker returned an invalid user count.");
  }
  return result.count;
}

export async function createFirebaseAuthUser(user) {
  return callAccountManager("/users/create", user);
}

export async function updateFirebaseAuthUser(user) {
  return callAccountManager("/users/update", user);
}

export async function deleteFirebaseAuthUser(uid) {
  return callAccountManager("/users/delete", { uid });
}

export async function setFirebaseAuthUserPassword(uid, password) {
  return callAccountManager("/users/password", { uid, password });
}

export async function sendFirebaseAuthPasswordReset(email) {
  return callAccountManager("/users/password-reset", { email });
}

function publishData() {
  if (typeof window.guideUSetRemoteData === "function") {
    window.guideUSetRemoteData({
      services: currentServices,
      offices: currentOffices,
      navigationSummaries: currentNavigationSummaries,
      appGeneral: currentAppGeneral,
      appMap: currentAppMap,
      developers: currentDevelopers,
      aboutSections: currentAboutSections,
      profileSections: currentProfileSections,
      feedback: currentFeedback,
      ready
    });
  }
}

function reportListenerError(collectionName, error) {
  console.error(`Failed to load ${collectionName} from Firestore.`, {
    code: error.code,
    message: error.message
  });
  if (typeof window.guideUFirestoreError === "function") {
    window.guideUFirestoreError(
      `Failed to load ${collectionName}: ${error.message || "Firestore request failed."}`
    );
  }
}

export function startAdminDataListeners() {
  requireAdmin();
  if (listeners.length) return;

  currentServices = [];
  currentOffices = [];
  currentNavigationSummaries = [];
  currentAppGeneral = {};
  currentAppMap = {};
  currentDevelopers = [];
  currentFeedback = [];
  currentAboutSections = [];
  currentProfileSections = [];
  ready = {
    services: false,
    offices: false,
    navigationSummaries: false,
    appGeneral: false,
    appMap: false,
    developers: false,
    feedback: false
  };
  publishData();

  listeners.push(onSnapshot(collection(db, "services"), snapshot => {
    currentServices = snapshot.docs.map(item => {
      const data = item.data();
      return {
        ...data,
        id: data.id || item.id,
        tags: normalizedTags(data.tags),
        requirements: normalizedRequirements(data.requirements),
        status: normalizedStatus(data.status),
        updated: data.updated || "",
        steps: Array.isArray(data.steps) ? data.steps : []
      };
    });
    ready = { ...ready, services: true };
    publishData();
  }, error => {
    currentServices = [];
    ready = { ...ready, services: false };
    publishData();
    reportListenerError("services", error);
  }));

  listeners.push(onSnapshot(collection(db, "offices"), snapshot => {
    currentOffices = snapshot.docs.map(item => {
      const data = item.data();
      delete data.status;
      return {
        ...data,
        id: data.id || item.id,
        tags: normalizedTags(data.tags),
        latitude: Number(data.latitude),
        longitude: Number(data.longitude),
        photo: typeof data.photo === "string" ? data.photo : "",
        photoPublicId: typeof data.photoPublicId === "string" ? data.photoPublicId : ""
      };
    });
    ready = { ...ready, offices: true };
    publishData();
  }, error => {
    currentOffices = [];
    ready = { ...ready, offices: false };
    publishData();
    reportListenerError("offices", error);
  }));

  listeners.push(onSnapshot(collection(db, "navigationSummaries"), snapshot => {
    currentNavigationSummaries = snapshot.docs
      .map(normalizeNavigationSummary)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    ready = { ...ready, navigationSummaries: true };
    publishData();
  }, error => {
    currentNavigationSummaries = [];
    ready = { ...ready, navigationSummaries: false };
    publishData();
    reportListenerError("navigationSummaries", error);
  }));

  listeners.push(onSnapshot(doc(db, "appSettings", "general"), snapshot => {
    currentAppGeneral = snapshot.exists() ? snapshot.data() : {};
    ready = { ...ready, appGeneral: true };
    publishData();
  }, error => {
    currentAppGeneral = {};
    ready = { ...ready, appGeneral: false };
    publishData();
    reportListenerError("appSettings/general", error);
  }));

  listeners.push(onSnapshot(doc(db, "appSettings", "map"), snapshot => {
    currentAppMap = snapshot.exists() ? snapshot.data() : {};
    ready = { ...ready, appMap: true };
    publishData();
  }, error => {
    currentAppMap = {};
    ready = { ...ready, appMap: false };
    publishData();
    reportListenerError("appSettings/map", error);
  }));

  listeners.push(onSnapshot(collection(db, "developers"), snapshot => {
    currentDevelopers = snapshot.docs.map(item => ({ id: item.id, ...item.data() }))
      .sort((a, b) => Number(a.order ?? a.displayOrder ?? 0) - Number(b.order ?? b.displayOrder ?? 0));
    ready = { ...ready, developers: true };
    publishData();
  }, error => {
    currentDevelopers = [];
    ready = { ...ready, developers: false };
    publishData();
    reportListenerError("developers", error);
  }));

  listeners.push(onSnapshot(collection(db, "feedback"), snapshot => {
    currentFeedback = snapshot.docs.map(item => ({ id: item.id, ...item.data() }))
      .sort((a, b) => {
        const dateA = timestampToIso(a.createdAt || a.submittedAt || a.updatedAt);
        const dateB = timestampToIso(b.createdAt || b.submittedAt || b.updatedAt);
        return dateB.localeCompare(dateA);
      });
    ready = { ...ready, feedback: true };
    publishData();
  }, error => {
    currentFeedback = [];
    ready = { ...ready, feedback: false };
    publishData();
    reportListenerError("feedback", error);
  }));
}

export function stopAdminDataListeners() {
  while (listeners.length) listeners.pop()();
  currentServices = [];
  currentOffices = [];
  currentNavigationSummaries = [];
  currentAppGeneral = {};
  currentAppMap = {};
  currentDevelopers = [];
  currentAboutSections = [];
  currentProfileSections = [];
  ready = {
    services: false,
    offices: false,
    navigationSummaries: false,
    appGeneral: false,
    appMap: false,
    developers: false
  };
  publishData();
}

async function createWithoutOverwrite(collectionName, id, data) {
  const documentRef = doc(db, collectionName, id);
  let created = false;

  await runTransaction(db, async transaction => {
    const existing = await transaction.get(documentRef);
    if (existing.exists()) return;
    transaction.set(documentRef, data);
    created = true;
  });

  return created;
}

export async function saveService(data, isNew) {
  requireAdmin();
  const { id, ...fields } = data;
  if (!id) throw new Error("A service ID is required.");
  fields.tags = normalizedTags(fields.tags);
  const documentRef = doc(db, "services", id);

  if (isNew) {
    const created = await createWithoutOverwrite("services", id, { id, ...fields });
    if (!created) throw new Error(`A service with ID "${id}" already exists.`);
  } else {
    await updateDoc(documentRef, { id, ...fields });
  }

  return { id, ...fields };
}

export async function deleteService(id) {
  requireAdmin();
  await deleteDoc(doc(db, "services", id));
}

export async function deleteNavigationSummary(id) {
  requireAdmin();
  if (typeof id !== "string" || !id.trim()) {
    throw new Error("A navigation transaction ID is required.");
  }
  await deleteDoc(doc(db, "navigationSummaries", id));
}

export async function deleteAllNavigationSummaries() {
  requireAdmin();
  const snapshot = await getDocs(collection(db, "navigationSummaries"));
  const deletedIds = [];

  try {
    for (let offset = 0; offset < snapshot.docs.length; offset += MAX_DELETES_PER_BATCH) {
      const documents = snapshot.docs.slice(offset, offset + MAX_DELETES_PER_BATCH);
      const batch = writeBatch(db);
      documents.forEach(document => batch.delete(document.ref));
      await batch.commit();
      deletedIds.push(...documents.map(document => document.id));
    }
  } catch (cause) {
    const error = new Error(
      `Deleted ${deletedIds.length} of ${snapshot.size} navigation logs before deletion failed: ` +
      `${cause?.message || cause}`
    );
    error.code = cause?.code || "firestore/batch-delete-failed";
    error.deletedIds = deletedIds;
    throw error;
  }

  return { deletedIds };
}

function validateOfficePhoto(file) {
  if (!(file instanceof Blob)) {
    throw new Error("Choose a valid office photo.");
  }
  if (file.size > MAX_OFFICE_PHOTO_BYTES) {
    throw new Error("Office photos must be 5 MB or smaller.");
  }
  const fileType = file.type.toLowerCase();
  const isSupportedType = OFFICE_PHOTO_TYPES.has(fileType)
    || (!fileType && file.name && OFFICE_PHOTO_EXTENSIONS.test(file.name));
  if (!isSupportedType) {
    throw new Error("Choose a JPG, JPEG, PNG, or WEBP image.");
  }
}

export async function uploadOfficePhoto(officeId, file, onProgress = () => {}) {
  requireAdmin();
  validateOfficePhoto(file);

  const user = auth.currentUser;
  if (!user) {
    const error = new Error("Sign in with the authorized GuideU administrator account before uploading an office photo.");
    error.code = "auth/required";
    throw error;
  }

  onProgress({ state: "signing" });
  let idToken;
  try {
    idToken = await user.getIdToken(true);
  } catch (cause) {
    const error = new Error(`Could not refresh the Firebase sign-in token: ${cause.message || cause}`);
    error.code = "auth/id-token-failed";
    throw error;
  }

  let signingResponse;
  let signingResult;
  const signingController = new AbortController();
  const signingTimeout = setTimeout(() => signingController.abort(), 30000);
  try {
    signingResponse = await fetch(CLOUDINARY_SIGNING_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${idToken}` },
      signal: signingController.signal
    });
    const responseText = await signingResponse.text();
    try {
      signingResult = JSON.parse(responseText);
    } catch {
      signingResult = { message: responseText };
    }
  } catch (cause) {
    if (cause.code) throw cause;
    if (cause.name === "AbortError") {
      const error = new Error("The Cloudinary signing request timed out.");
      error.code = "cloudinary/signing-timeout";
      throw error;
    }
    if (cause instanceof TypeError) {
      const error = new Error(
        "Could not reach the Cloudinary signing Worker. Check its CORS settings allow this website origin, POST, and the Authorization header."
      );
      error.code = "cloudinary/signing-network-error";
      throw error;
    }
    throw cause;
  } finally {
    clearTimeout(signingTimeout);
  }

  if (!signingResponse.ok) {
    const detail = signingResult?.error?.message || signingResult?.error || signingResult?.message;
    const error = new Error(
      typeof detail === "string"
        ? detail
        : `The signing Worker rejected the request (HTTP ${signingResponse.status}).`
    );
    error.code = signingResponse.status === 401 || signingResponse.status === 403
      ? "cloudinary/signing-unauthorized"
      : "cloudinary/signing-failed";
    throw error;
  }

  const {
    cloudName,
    apiKey,
    uploadPreset,
    timestamp,
    signature
  } = signingResult || {};
  if (
    cloudName !== CLOUDINARY_CLOUD_NAME
    || uploadPreset !== CLOUDINARY_UPLOAD_PRESET
    || typeof apiKey !== "string" || !apiKey
    || (typeof timestamp !== "string" && typeof timestamp !== "number")
    || !String(timestamp)
    || typeof signature !== "string" || !signature
  ) {
    const error = new Error(
      "The signing Worker response is missing valid signed upload parameters or does not match the configured Cloudinary cloud and preset."
    );
    error.code = "cloudinary/invalid-signing-response";
    throw error;
  }

  const formData = new FormData();
  formData.append("file", file);
  formData.append("api_key", apiKey);
  formData.append("timestamp", String(timestamp));
  formData.append("upload_preset", uploadPreset);
  formData.append("signature", signature);
  const uploadController = new AbortController();
  const uploadTimeout = setTimeout(() => uploadController.abort(), 60000);

  try {
    onProgress({ state: "uploading" });
    const response = await fetch(CLOUDINARY_UPLOAD_URL, {
      method: "POST",
      body: formData,
      signal: uploadController.signal
    });
    let result;
    try {
      result = await response.json();
    } catch {
      const parseError = new Error("Cloudinary returned an unreadable response.");
      parseError.code = "cloudinary/invalid-response";
      throw parseError;
    }
    if (!response.ok) {
      const error = new Error(result.error?.message || `Cloudinary upload failed with HTTP ${response.status}.`);
      error.code = "cloudinary/upload-failed";
      throw error;
    }
    if (typeof result.secure_url !== "string" || typeof result.public_id !== "string") {
      const error = new Error("Cloudinary returned an incomplete image response.");
      error.code = "cloudinary/invalid-response";
      throw error;
    }
    onProgress({ state: "complete" });
    return {
      url: result.secure_url,
      publicId: result.public_id
    };
  } catch (error) {
    if (error.name === "AbortError") {
      const timeoutError = new Error("The Cloudinary upload timed out. Check your connection and try again.");
      timeoutError.code = "cloudinary/upload-timeout";
      throw timeoutError;
    }
    if (error instanceof TypeError) {
      const networkError = new Error(
        "Could not complete the Cloudinary upload. Check your internet connection and that Cloudinary allows browser uploads from this website."
      );
      networkError.code = "cloudinary/network-error";
      throw networkError;
    }
    throw error;
  } finally {
    clearTimeout(uploadTimeout);
  }
}

async function deleteCloudinaryOfficePhoto(publicId) {
  requireAdmin();
  const user = auth.currentUser;
  if (!user) {
    const error = new Error("Sign in with the authorized GuideU administrator account before removing an office photo.");
    error.code = "auth/required";
    throw error;
  }

  let idToken;
  try {
    idToken = await user.getIdToken(true);
  } catch (cause) {
    const error = new Error(`Could not refresh the Firebase sign-in token: ${cause.message || cause}`);
    error.code = "auth/id-token-failed";
    throw error;
  }

  let response;
  let result;
  try {
    response = await fetch(CLOUDINARY_DELETE_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${idToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ publicId })
    });
    try {
      result = await response.json();
    } catch {
      const error = new Error("The Cloudinary deletion Worker returned an unreadable response.");
      error.code = "cloudinary/delete-invalid-response";
      throw error;
    }
  } catch (cause) {
    if (cause.code) throw cause;
    if (cause instanceof TypeError) {
      const error = new Error(
        "Could not reach the Cloudinary deletion Worker. Check its CORS settings allow this website origin, POST, and the Authorization header."
      );
      error.code = "cloudinary/delete-network-error";
      throw error;
    }
    throw cause;
  }

  if (!response.ok || result?.deleted !== true) {
    const error = new Error(
      result?.error || `The Cloudinary Worker could not delete this image (HTTP ${response.status}).`
    );
    error.code = response.status === 401 || response.status === 403
      ? "cloudinary/delete-unauthorized"
      : "cloudinary/delete-failed";
    throw error;
  }
}

export async function saveOffice(data, options = {}) {
  requireAdmin();
  const { id, ...fields } = data;
  if (!id) throw new Error("An office ID is required.");
  let photo = options.removePhoto ? "" : fields.photo || "";
  const previousPhotoPublicId = fields.photoPublicId || "";
  let photoPublicId = fields.photoPublicId || "";
  let uploadedPhoto = null;

  if (options.photoFile) {
    uploadedPhoto = await uploadOfficePhoto(id, options.photoFile, options.onPhotoProgress);
    photo = uploadedPhoto.url;
    photoPublicId = uploadedPhoto.publicId;
  }

  const office = { id, ...fields, tags: normalizedTags(fields.tags), photo, photoPublicId };
  const documentRef = doc(db, "offices", id);

  try {
    if (options.isNew) {
      const created = await createWithoutOverwrite("offices", id, office);
      if (!created) throw new Error(`An office with ID "${id}" already exists.`);
    } else {
      await updateDoc(documentRef, office);
    }
  } catch (error) {
    if (uploadedPhoto) {
      console.warn("Cloudinary photo uploaded, but the Firestore office save failed; the asset was not deleted.", {
        publicId: uploadedPhoto.publicId,
        code: error.code,
        message: error.message
      });
    }
    throw error;
  }

  let photoCleanupWarning = "";
  if (options.removePhoto && (fields.photo || previousPhotoPublicId)) {
    if (previousPhotoPublicId) {
      try {
        options.onPhotoProgress?.({ state: "deleting" });
        await deleteCloudinaryOfficePhoto(previousPhotoPublicId);
        await updateDoc(documentRef, { photoPublicId: "" });
        photoPublicId = "";
      } catch (error) {
        photoCleanupWarning =
          `The office photo was removed from the website, but Cloudinary deletion failed: ${error.message}`;
        console.error("Office photo was cleared in Firestore but its Cloudinary asset could not be deleted.", {
          publicId: previousPhotoPublicId,
          code: error.code,
          message: error.message
        });
      }
    } else {
      photoCleanupWarning =
        "The photo URL was removed, but this office has no photoPublicId, so its Cloudinary asset could not be identified for deletion.";
    }
  }

  return {
    office: { ...office, photoPublicId },
    photoCleanupWarning
  };
}

export async function deleteOffice(id) {
  requireAdmin();
  const services = await getDocs(collection(db, "services"));
  const references = [];

  services.forEach(service => {
    const serviceData = service.data();
    (serviceData.steps || []).forEach(step => {
      if (step.officeId === id) references.push(serviceData.name || service.id);
    });
  });

  if (references.length) {
    throw new Error(`This office is assigned to ${[...new Set(references)].join(", ")}. Remove or reassign those steps first.`);
  }

  await deleteDoc(doc(db, "offices", id));
  return { photoCleanupWarning: "" };
}

export async function saveAppGeneral(data) {
  requireAdmin();
  const schoolName = String(data.schoolName || "").trim();
  const description = String(data.description || "").trim();
  const developedAs = String(data.developedAs || "").trim();
  const version = String(data.version || "").trim();
  const features = Array.isArray(data.features)
    ? data.features.map(feature => String(feature).trim()).filter(Boolean)
    : [];
  if (!schoolName || !description || !developedAs || !version) {
    throw new Error("University name, description, developed as, and version are required.");
  }
  if (!features.length) throw new Error("At least one key feature is required.");
  await setDoc(doc(db, "appSettings", "general"), {
    schoolName,
    description,
    features,
    developedAs,
    version,
    updatedAt: serverTimestamp()
  }, { merge: true });
}

export async function saveAppMap(data) {
  requireAdmin();
  const latitude = Number(data.latitude);
  const longitude = Number(data.longitude);
  const zoom = Number(data.zoom);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    throw new Error("Latitude must be between -90 and 90.");
  }
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new Error("Longitude must be between -180 and 180.");
  }
  if (!Number.isFinite(zoom) || zoom < 0 || zoom > 22) {
    throw new Error("Zoom level must be between 0 and 22.");
  }
  await setDoc(doc(db, "appSettings", "map"), {
    latitude,
    longitude,
    zoom,
    updatedAt: serverTimestamp()
  }, { merge: true });
}

function validatePrivacyNoticeContent(content) {
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("Privacy notice text is required.");
  }
  if (content.length > 20000) {
    throw new Error("Privacy notice text must be 20,000 characters or fewer.");
  }
  return content;
}

export async function loadPrivacyNotice() {
  requireAdmin();
  const [draftSnapshot, activeSnapshot] = await Promise.all([
    getDoc(doc(db, "adminSettings", "privacyNoticeDraft")),
    getDoc(doc(db, "appSettings", "privacyNotice"))
  ]);
  return {
    draft: draftSnapshot.exists() ? draftSnapshot.data() : null,
    active: activeSnapshot.exists() ? activeSnapshot.data() : null
  };
}

export async function savePrivacyNoticeDraft(content) {
  requireAdmin();
  content = validatePrivacyNoticeContent(content);
  await setDoc(doc(db, "adminSettings", "privacyNoticeDraft"), {
    content,
    updatedAt: serverTimestamp(),
    updatedBy: auth.currentUser.uid
  }, { merge: true });
}

export async function publishPrivacyNotice(content) {
  requireAdmin();
  content = validatePrivacyNoticeContent(content);
  const isDraft = false;
  const activeRef = doc(db, "appSettings", "privacyNotice");
  const draftRef = doc(db, "adminSettings", "privacyNoticeDraft");
  const publishedBy = auth.currentUser.uid;

  return runTransaction(db, async transaction => {
    const activeSnapshot = await transaction.get(activeRef);
    const activeVersion = activeSnapshot.exists()
      ? String(activeSnapshot.data().version || "")
      : "guideu-privacy-notice-draft-v1";
    const versionMatch = activeVersion.match(/^guideu-privacy-notice-v(\d+)$/);
    const nextVersion = versionMatch
      ? Number(versionMatch[1]) + 1
      : 2;
    const version = `guideu-privacy-notice-v${nextVersion}`;

    transaction.set(activeRef, {
      content,
      version,
      isDraft,
      publishedAt: serverTimestamp(),
      publishedBy
    });
    transaction.set(draftRef, {
      content,
      updatedAt: serverTimestamp(),
      updatedBy: publishedBy
    }, { merge: true });
    return { version, isDraft };
  });
}

export async function getPrivacyAcknowledgments() {
  requireAdmin();
  const idToken = await auth.currentUser.getIdToken();
  const response = await fetch(
    "https://firestore.googleapis.com/v1/projects/guideu-43064/databases/(default)/documents/privacyAcknowledgments",
    { headers: { Authorization: `Bearer ${idToken}` } }
  );
  if (!response.ok) {
    throw new Error(`Firestore acknowledgment read failed: ${response.status}`);
  }
  const payload = await response.json();
  const latestByUid = new Map();
  for (const item of payload.documents || []) {
    const fields = item.fields || {};
    const data = {
      uid: fields.uid?.stringValue,
      userId: fields.userId?.stringValue,
      accepted: fields.accepted?.booleanValue,
      noticeVersion: fields.noticeVersion?.stringValue,
      privacyNoticeVersion: fields.privacyNoticeVersion?.stringValue,
      acceptedAt: fields.acceptedAt?.timestampValue
        ? {
            seconds: Math.floor(
              new Date(fields.acceptedAt.timestampValue).getTime() / 1000
            )
          }
        : null
    };
    const uid = typeof data.uid === "string"
      ? data.uid
      : typeof data.userId === "string"
        ? data.userId
        : "";
    const noticeVersion = typeof data.noticeVersion === "string"
      ? data.noticeVersion
      : typeof data.privacyNoticeVersion === "string"
        ? data.privacyNoticeVersion
        : "";
    if (!uid
      || data.accepted !== true) continue;

    const previous = latestByUid.get(uid);
    const acceptedAtMillis = data.acceptedAt?.toMillis?.()
      ?? (typeof data.acceptedAt?.seconds === "number"
        ? data.acceptedAt.seconds * 1000
        : NaN);
    const previousMillis = previous?.acceptedAt?.toMillis?.()
      ?? (typeof previous?.acceptedAt?.seconds === "number"
        ? previous.acceptedAt.seconds * 1000
        : NaN);

    if (!previous
      || (Number.isFinite(acceptedAtMillis)
        && (!Number.isFinite(previousMillis) || acceptedAtMillis > previousMillis))) {
      latestByUid.set(uid, { acceptedAt: data.acceptedAt ?? null });
    }
  }
  return Object.fromEntries(latestByUid);
}

export async function uploadAppContentImage(file, onProgress = () => {}) {
  return uploadOfficePhoto("app-content", file, onProgress);
}

export async function deleteAppContentImage(publicId) {
  if (!publicId) return;
  await deleteCloudinaryOfficePhoto(publicId);
}

export async function saveDeveloper(data) {
  requireAdmin();
  const id = String(data.id || "").trim();
  if (!id) throw new Error("A developer ID is required.");
  const name = String(data.name || "").trim();
  if (!name) throw new Error("Developer name is required.");
  const order = Number(data.order);
  if (!Number.isInteger(order) || order < 0) throw new Error("Display order must be a non-negative integer.");
  await setDoc(doc(db, "developers", id), {
    id,
    name,
    position: String(data.position || "").trim(),
    affiliation: String(data.affiliation || data.school || "").trim(),
    description: String(data.description || "").trim(),
    photo: String(data.photo || "").trim(),
    photoPublicId: String(data.photoPublicId || "").trim(),
    order,
    updatedAt: serverTimestamp()
  }, { merge: true });
}

export async function deleteDeveloper(id) {
  requireAdmin();
  await deleteDoc(doc(db, "developers", id));
}

export async function saveAboutSection(data) {
  requireAdmin();
  const id = String(data.id || "").trim();
  if (!id) throw new Error("An About section ID is required.");
  const title = String(data.title || "").trim();
  if (!title) throw new Error("Section title is required.");
  const order = Number(data.order);
  if (!Number.isInteger(order) || order < 0) throw new Error("Display order must be a non-negative integer.");
  await setDoc(doc(db, "aboutSections", id), {
    id,
    title,
    content: String(data.content || "").trim(),
    image: String(data.image || "").trim(),
    imagePublicId: String(data.imagePublicId || "").trim(),
    active: data.active !== false,
    order,
    updatedAt: serverTimestamp()
  }, { merge: true });
}

export async function deleteAboutSection(id) {
  requireAdmin();
  await deleteDoc(doc(db, "aboutSections", id));
}

export async function saveProfileSection(data) {
  requireAdmin();
  const id = String(data.id || "").trim();
  if (!id) throw new Error("A Profile section ID is required.");
  const title = String(data.title || "").trim();
  if (!title) throw new Error("Profile section title is required.");
  const order = Number(data.order);
  if (!Number.isInteger(order) || order < 0) throw new Error("Display order must be a non-negative integer.");
  await setDoc(doc(db, "profileSections", id), {
    id,
    title,
    icon: String(data.icon || "info").trim(),
    description: String(data.description || "").trim(),
    content: String(data.content || "").trim(),
    active: data.active !== false,
    order,
    updatedAt: serverTimestamp()
  }, { merge: true });
}

export async function deleteProfileSection(id) {
  requireAdmin();
  await deleteDoc(doc(db, "profileSections", id));
}

export async function updateFeedbackStatus(id, status) {
  requireAdmin();
  if (!id) throw new Error("A feedback ID is required.");
  const allowed = new Set(["New", "In Review", "Resolved"]);
  if (!allowed.has(status)) throw new Error("Invalid feedback status.");
  await updateDoc(doc(db, "feedback", id), {
    status,
    updatedAt: serverTimestamp()
  });
}

export async function saveFeedbackReply(id, reply) {
  requireAdmin();
  if (!id) throw new Error("A feedback ID is required.");
  const replyText = String(reply || "").trim();
  if (!replyText) throw new Error("Reply message is required.");
  await updateDoc(doc(db, "feedback", id), {
    reply: replyText,
    repliedAt: serverTimestamp(),
    repliedBy: "Administrator",
    status: "Resolved",
    updatedAt: serverTimestamp()
  });
}

export async function deleteFeedback(id) {
  requireAdmin();
  if (!id) throw new Error("A feedback ID is required.");
  await deleteDoc(doc(db, "feedback", id));
}

export async function deleteAllFeedback() {
  requireAdmin();
  const snapshot = await getDocs(collection(db, "feedback"));
  let deletedCount = 0;

  try {
    for (let offset = 0; offset < snapshot.docs.length; offset += MAX_DELETES_PER_BATCH) {
      const documents = snapshot.docs.slice(offset, offset + MAX_DELETES_PER_BATCH);
      const batch = writeBatch(db);
      documents.forEach(document => batch.delete(document.ref));
      await batch.commit();
      deletedCount += documents.length;
    }
  } catch (cause) {
    const error = new Error(
      `Deleted ${deletedCount} of ${snapshot.size} feedback submissions before deletion failed: ` +
      `${cause?.message || cause}`
    );
    error.code = cause?.code || "firestore/batch-delete-failed";
    error.deletedCount = deletedCount;
    throw error;
  }

  return { deletedCount };
}

function normalizedStatus(value) {
  return value === "Published" || value === "Draft" ? value : "Draft";
}

function normalizedRequirements(value) {
  const entries = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\n,;]+/)
      : [];
  return entries.map(item => String(item).trim()).filter(Boolean);
}

function normalizedTags(value) {
  const entries = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  const seen = new Set();
  return entries
    .flatMap(item => typeof item === "string" ? item.split(",") : [])
    .map(item => item.trim())
    .filter(item => {
      const key = item.toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}
