"use strict";

const PROJECT_ID = "guideu-43064";
const ADMIN_UID = "oYJ7iSsUBnOQ22YoPGFzEzohQWg2";
const OAUTH_SCOPE = "https://www.googleapis.com/auth/identitytoolkit";
const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const IDENTITY_TOOLKIT_URL = "https://identitytoolkit.googleapis.com";
const MAX_BODY_BYTES = 16 * 1024;
const allowedOriginPattern = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/;

let cachedAccessToken = "";
let cachedAccessTokenExpiresAt = 0;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function isAllowedOrigin(origin) {
  if (typeof origin !== "string") {
    return false;
  }

  if (!allowedOriginPattern.test(origin)) {
    return false;
  }

  try {
    const url = new URL(origin);
    const port = url.port ? Number(url.port) : 0;
    return url.origin === origin && (port === 0 || (port >= 1 && port <= 65535));
  } catch {
    return false;
  }
}

function isConfiguredOrigin(origin, env) {
  if (
    typeof origin !== "string"
    || typeof env.ALLOWED_ORIGINS !== "string"
    || !env.ALLOWED_ORIGINS.split(",").some(value => value.trim() === origin)
  ) {
    return false;
  }

  try {
    const url = new URL(origin);
    return url.protocol === "https:" && url.origin === origin;
  } catch {
    return false;
  }
}

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    "Cache-Control": "no-store",
    "Vary": "Origin"
  };
}

function jsonResponse(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...(origin ? corsHeaders(origin) : { "Cache-Control": "no-store" }),
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}

function base64UrlEncode(bytes) {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function encodeJsonBase64Url(value) {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));
}

function decodePrivateKey(pem) {
  const base64 = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s/g, "");

  if (!base64) {
    throw new HttpError(500, "Worker service-account configuration is invalid.");
  }

  const binary = atob(base64);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

function getServiceAccount(env) {
  if (typeof env.GOOGLE_SERVICE_ACCOUNT_JSON !== "string"
      || !env.GOOGLE_SERVICE_ACCOUNT_JSON.trim()) {
    throw new HttpError(500, "Worker service-account configuration is missing.");
  }

  let account;
  try {
    account = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON);
  } catch {
    throw new HttpError(500, "Worker service-account configuration is invalid.");
  }

  if (
    account?.type !== "service_account"
    || account.project_id !== PROJECT_ID
    || typeof account.client_email !== "string"
    || !account.client_email
    || typeof account.private_key !== "string"
    || !account.private_key.includes("BEGIN PRIVATE KEY")
    || (account.token_uri && account.token_uri !== OAUTH_TOKEN_URL)
  ) {
    throw new HttpError(500, "Worker service-account configuration is invalid.");
  }

  return account;
}

async function createServiceAccountAssertion(account) {
  const now = Math.floor(Date.now() / 1000);
  const encodedHeader = encodeJsonBase64Url({ alg: "RS256", typ: "JWT" });
  const encodedPayload = encodeJsonBase64Url({
    iss: account.client_email,
    scope: OAUTH_SCOPE,
    aud: OAUTH_TOKEN_URL,
    iat: now,
    exp: now + 3600
  });
  const unsignedAssertion = `${encodedHeader}.${encodedPayload}`;
  const signingKey = await crypto.subtle.importKey(
    "pkcs8",
    decodePrivateKey(account.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    signingKey,
    new TextEncoder().encode(unsignedAssertion)
  );

  return `${unsignedAssertion}.${base64UrlEncode(new Uint8Array(signature))}`;
}

async function getGoogleAccessToken(env) {
  if (cachedAccessToken && Date.now() < cachedAccessTokenExpiresAt - 60_000) {
    return cachedAccessToken;
  }

  const account = getServiceAccount(env);
  const assertion = await createServiceAccountAssertion(account);
  let response;
  try {
    response = await fetch(OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion
      })
    });
  } catch {
    throw new HttpError(502, "Google OAuth token service is unavailable.");
  }

  if (!response.ok) {
    console.error("Google OAuth token request failed.", { status: response.status });
    throw new HttpError(502, "Google OAuth token request failed.");
  }

  let tokenResult;
  try {
    tokenResult = await response.json();
  } catch {
    throw new HttpError(502, "Google OAuth returned an invalid response.");
  }

  if (
    typeof tokenResult.access_token !== "string"
    || !tokenResult.access_token
    || !Number.isFinite(Number(tokenResult.expires_in))
  ) {
    throw new HttpError(502, "Google OAuth returned an invalid response.");
  }

  cachedAccessToken = tokenResult.access_token;
  cachedAccessTokenExpiresAt = Date.now() + Number(tokenResult.expires_in) * 1000;
  return cachedAccessToken;
}

async function parseUpstreamJson(response, service) {
  let result;
  try {
    result = await response.json();
  } catch {
    if (!response.ok) {
      console.error(`${service} request failed.`, { status: response.status });
      throw new HttpError(502, `${service} request failed.`);
    }
    throw new HttpError(502, `${service} returned an invalid response.`);
  }

  if (!response.ok) {
    console.error(`${service} request failed.`, { status: response.status });
    throw new HttpError(502, `${service} request failed.`);
  }

  return result;
}

async function firebaseRequest(url, options, service) {
  let response;
  try {
    response = await fetch(url, options);
  } catch {
    throw new HttpError(502, `${service} is unavailable.`);
  }

  return parseUpstreamJson(response, service);
}

async function verifyAdministrator(request, env) {
  if (typeof env.FIREBASE_API_KEY !== "string" || !env.FIREBASE_API_KEY.trim()) {
    throw new HttpError(500, "Worker Firebase API key configuration is missing.");
  }

  const authorization = request.headers.get("Authorization") || "";
  const match = authorization.match(/^Bearer ([A-Za-z0-9._~-]+)$/);
  if (!match) {
    throw new HttpError(401, "A Firebase administrator sign-in is required.");
  }

  let response;
  try {
    response = await fetch(
      `${IDENTITY_TOOLKIT_URL}/v1/accounts:lookup?key=${encodeURIComponent(env.FIREBASE_API_KEY)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken: match[1] })
      }
    );
  } catch {
    throw new HttpError(502, "Firebase token verification is unavailable.");
  }

  if (!response.ok) {
    console.error("Firebase administrator token verification failed.", {
      status: response.status
    });
    throw new HttpError(401, "The Firebase sign-in token is invalid or expired.");
  }

  let result;
  try {
    result = await response.json();
  } catch {
    throw new HttpError(502, "Firebase token verification returned an invalid response.");
  }

  const user = result?.users?.[0];
  if (!user || user.localId !== ADMIN_UID || user.disabled === true) {
    throw new HttpError(403, "Authorized administrator access is required.");
  }
}

async function readJsonBody(request) {
  const contentType = request.headers.get("Content-Type") || "";
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    throw new HttpError(415, "Content-Type must be application/json.");
  }

  const declaredLength = Number(request.headers.get("Content-Length") || 0);
  if (declaredLength > MAX_BODY_BYTES) {
    throw new HttpError(413, "Request body is too large.");
  }

  let text;
  try {
    text = await request.text();
  } catch {
    throw new HttpError(400, "Request body could not be read.");
  }

  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
    throw new HttpError(413, "Request body is too large.");
  }

  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("Invalid JSON object.");
    }
    return body;
  } catch {
    throw new HttpError(400, "A valid JSON object is required.");
  }
}

function validateUid(uid) {
  if (typeof uid !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(uid)) {
    throw new HttpError(400, "A valid user UID is required.");
  }
  return uid;
}

function validateEmail(email) {
  if (
    typeof email !== "string"
    || email.length > 254
    || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    throw new HttpError(400, "A valid email address is required.");
  }
  return email.trim();
}

function safeUser(user) {
  return {
    uid: user.localId || "",
    email: user.email || "",
    displayName: user.displayName || "",
    disabled: user.disabled === true,
    emailVerified: user.emailVerified === true,
    creationTime: user.createdAt || user.creationTime || "",
    lastSignInTime: user.lastLoginAt || user.lastSignInTime || ""
  };
}

function projectAccountsUrl(method, query = "") {
  return `${IDENTITY_TOOLKIT_URL}/v1/projects/${encodeURIComponent(PROJECT_ID)}/accounts:${method}${query}`;
}

async function listUsers(body, env) {
  const maxResults = body.pageSize === undefined ? 100 : Number(body.pageSize);
  if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 1000) {
    throw new HttpError(400, "pageSize must be an integer from 1 to 1000.");
  }

  const params = new URLSearchParams({ maxResults: String(maxResults) });
  if (body.pageToken !== undefined) {
    if (typeof body.pageToken !== "string" || !body.pageToken || body.pageToken.length > 4096) {
      throw new HttpError(400, "pageToken must be a non-empty string.");
    }
    params.set("nextPageToken", body.pageToken);
  }

  const accessToken = await getGoogleAccessToken(env);
  const result = await firebaseRequest(
    projectAccountsUrl("batchGet", `?${params}`),
    { method: "GET", headers: { Authorization: `Bearer ${accessToken}` } },
    "Firebase user listing"
  );

  if (!Array.isArray(result.users)) {
    throw new HttpError(502, "Firebase user listing returned an invalid response.");
  }

  return {
    users: result.users.map(safeUser),
    nextPageToken: typeof result.nextPageToken === "string" ? result.nextPageToken : null
  };
}

async function countUsers(body, env) {
  const accessToken = await getGoogleAccessToken(env);
  let count = 0;
  let pageToken;

  do {
    const params = new URLSearchParams({ maxResults: "1000" });
    if (pageToken) params.set("nextPageToken", pageToken);

    const result = await firebaseRequest(
      projectAccountsUrl("batchGet", `?${params}`),
      { method: "GET", headers: { Authorization: `Bearer ${accessToken}` } },
      "Firebase user count"
    );
    if (!Array.isArray(result.users)) {
      throw new HttpError(502, "Firebase user count returned an invalid response.");
    }

    count += result.users.filter(user =>
      user.localId !== ADMIN_UID
      && user.email?.toLowerCase() !== "admin@guideu.local"
    ).length;
    pageToken = typeof result.nextPageToken === "string" ? result.nextPageToken : null;
  } while (pageToken);

  return { count };
}

async function createUser(body, env) {
  const email = validateEmail(body.email);
  if (
    typeof body.password !== "string"
    || body.password.length < 6
    || new TextEncoder().encode(body.password).byteLength > 4096
  ) {
    throw new HttpError(400, "Password must contain at least 6 characters and be no more than 4096 bytes.");
  }

  const requestBody = {
    email,
    password: body.password,
    returnSecureToken: false
  };

  if (body.displayName !== undefined) {
    if (typeof body.displayName !== "string" || body.displayName.length > 256) {
      throw new HttpError(400, "displayName must be a string of at most 256 characters.");
    }
    requestBody.displayName = body.displayName.trim();
  }

  const result = await firebaseRequest(
    `${IDENTITY_TOOLKIT_URL}/v1/accounts:signUp?key=${encodeURIComponent(env.FIREBASE_API_KEY)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody)
    },
    "Firebase account creation"
  );

  return {
    user: {
      uid: result.localId || "",
      email: result.email || email,
      displayName: requestBody.displayName || "",
      disabled: false,
      emailVerified: false,
      creationTime: "",
      lastSignInTime: ""
    }
  };
}

async function updateUser(body, env) {
  const uid = validateUid(body.uid);
  if (!Object.hasOwn(body, "email")
      && !Object.hasOwn(body, "displayName")
      && !Object.hasOwn(body, "disabled")) {
    throw new HttpError(400, "Provide email, displayName, or disabled to update.");
  }
  if (Object.hasOwn(body, "disabled") && typeof body.disabled !== "boolean") {
    throw new HttpError(400, "disabled must be a boolean.");
  }
  if (uid === ADMIN_UID && body.disabled === true) {
    throw new HttpError(403, "The administrator account cannot be disabled.");
  }

  const requestBody = { localId: uid };
  if (Object.hasOwn(body, "email")) {
    requestBody.email = validateEmail(body.email);
  }
  if (Object.hasOwn(body, "displayName")) {
    if (typeof body.displayName !== "string" || body.displayName.length > 256) {
      throw new HttpError(400, "displayName must be a string of at most 256 characters.");
    }
    requestBody.displayName = body.displayName.trim();
  }
  if (Object.hasOwn(body, "disabled")) {
    requestBody.disableUser = body.disabled;
  }

  const accessToken = await getGoogleAccessToken(env);
  const result = await firebaseRequest(
    projectAccountsUrl("update"),
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(requestBody)
    },
    "Firebase account update"
  );

  return { user: safeUser(result) };
}

async function deleteUser(body, env) {
  const uid = validateUid(body.uid);
  if (uid === ADMIN_UID) {
    throw new HttpError(403, "The administrator account cannot be deleted.");
  }

  const accessToken = await getGoogleAccessToken(env);
  await firebaseRequest(
    projectAccountsUrl("delete"),
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ localId: uid })
    },
    "Firebase account deletion"
  );

  return { uid, deleted: true };
}

async function setUserPassword(body, env) {
  const uid = validateUid(body.uid);
  if (uid === ADMIN_UID) {
    throw new HttpError(403, "The administrator account password cannot be changed here.");
  }
  if (
    typeof body.password !== "string"
    || body.password.length < 6
    || new TextEncoder().encode(body.password).byteLength > 4096
  ) {
    throw new HttpError(400, "Password must contain at least 6 characters and be no more than 4096 bytes.");
  }

  const accessToken = await getGoogleAccessToken(env);
  await firebaseRequest(
    projectAccountsUrl("update"),
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        localId: uid,
        password: body.password,
        returnSecureToken: false
      })
    },
    "Firebase password update"
  );

  return { uid, updated: true };
}

async function sendPasswordReset(body, env) {
  const email = validateEmail(body.email);
  await firebaseRequest(
    `${IDENTITY_TOOLKIT_URL}/v1/accounts:sendOobCode?key=${encodeURIComponent(env.FIREBASE_API_KEY)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestType: "PASSWORD_RESET", email })
    },
    "Firebase password-reset request"
  );

  return { email, requested: true };
}

async function handleRequest(request, env, origin) {
  const url = new URL(request.url);
  if (request.method !== "POST") {
    throw new HttpError(405, "Method not allowed.");
  }

  const routeHandlers = {
    "/users/list": listUsers,
    "/users/count": countUsers,
    "/users/create": createUser,
    "/users/update": updateUser,
    "/users/delete": deleteUser,
    "/users/password": setUserPassword,
    "/users/password-reset": sendPasswordReset
  };
  const handler = routeHandlers[url.pathname];
  if (!handler) {
    throw new HttpError(404, "Endpoint not found.");
  }

  await verifyAdministrator(request, env);
  const body = await readJsonBody(request);
  const result = await handler(body, env);
  return jsonResponse(result, 200, origin);
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    if (!isAllowedOrigin(origin) && !isConfiguredOrigin(origin, env)) {
      return jsonResponse({ error: "Origin not allowed." }, 403, null);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(origin)
      });
    }

    try {
      return await handleRequest(request, env, origin);
    } catch (error) {
      if (error instanceof HttpError) {
        return jsonResponse({ error: error.message }, error.status, origin);
      }

      console.error("Account manager request failed unexpectedly.");
      return jsonResponse(
        { error: "Unable to process the account-management request." },
        500,
        origin
      );
    }
  }
};
