const MAX_BODY_BYTES = 2 * 1024;
const MAX_ROUTE_POINTS = 10_000;
const DEFAULT_MAX_ROUTE_DISTANCE_METERS = 50_000;
const FIREBASE_IDENTITY_TOOLKIT_URL =
  "https://identitytoolkit.googleapis.com/v1/accounts:lookup";
const ORS_ATTRIBUTION = "openrouteservice · © OpenStreetMap contributors";

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function jsonResponse(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    },
  });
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

  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
    throw new HttpError(413, "Request body is too large.");
  }

  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("Invalid body.");
    }
    return body;
  } catch {
    throw new HttpError(400, "A valid JSON object is required.");
  }
}

function readCoordinate(value, fieldName) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, `${fieldName} must contain latitude and longitude.`);
  }

  const { latitude, longitude } = value;
  if (
    typeof latitude !== "number" ||
    !Number.isFinite(latitude) ||
    latitude < -90 ||
    latitude > 90
  ) {
    throw new HttpError(400, `${fieldName} latitude is invalid.`);
  }
  if (
    typeof longitude !== "number" ||
    !Number.isFinite(longitude) ||
    longitude < -180 ||
    longitude > 180
  ) {
    throw new HttpError(400, `${fieldName} longitude is invalid.`);
  }

  return { latitude, longitude };
}

function haversineDistanceMeters(start, end) {
  const radians = degrees => (degrees * Math.PI) / 180;
  const latitudeDelta = radians(end.latitude - start.latitude);
  const longitudeDelta = radians(end.longitude - start.longitude);
  const startLatitude = radians(start.latitude);
  const endLatitude = radians(end.latitude);
  const a =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(startLatitude) *
      Math.cos(endLatitude) *
      Math.sin(longitudeDelta / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function validateRouteRequest(body, env) {
  const origin = readCoordinate(body.origin, "origin");
  const destination = readCoordinate(body.destination, "destination");
  const maxDistance = Number(
    env.MAX_ROUTE_DISTANCE_METERS || DEFAULT_MAX_ROUTE_DISTANCE_METERS,
  );
  if (!Number.isFinite(maxDistance) || maxDistance < 1) {
    throw new HttpError(500, "Routing distance limit is misconfigured.");
  }

  const straightLineDistance = haversineDistanceMeters(origin, destination);
  if (straightLineDistance < 2) {
    throw new HttpError(422, "You are already at this destination.");
  }
  if (straightLineDistance > maxDistance) {
    throw new HttpError(422, "The destination is outside the supported walking range.");
  }

  return { origin, destination };
}

async function verifyFirebaseUser(request, env) {
  if (!env.FIREBASE_API_KEY || !env.FIREBASE_PROJECT_ID) {
    throw new HttpError(503, "Routing authentication is not configured.");
  }

  const authorization = request.headers.get("Authorization") || "";
  const match = authorization.match(/^Bearer ([A-Za-z0-9._~-]{1,8192})$/);
  if (!match) {
    throw new HttpError(401, "A valid GuideU sign-in is required.");
  }

  let response;
  try {
    response = await fetch(
      `${FIREBASE_IDENTITY_TOOLKIT_URL}?key=${encodeURIComponent(env.FIREBASE_API_KEY)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken: match[1] }),
      },
    );
  } catch {
    throw new HttpError(503, "GuideU sign-in could not be verified right now.");
  }

  if (!response.ok) {
    throw new HttpError(401, "The GuideU sign-in token is invalid or expired.");
  }

  let result;
  try {
    result = await response.json();
  } catch {
    throw new HttpError(503, "GuideU sign-in verification returned an invalid response.");
  }

  const user = result?.users?.[0];
  if (
    !user ||
    typeof user.localId !== "string" ||
    user.localId.length === 0 ||
    user.disabled === true
  ) {
    throw new HttpError(401, "A valid GuideU sign-in is required.");
  }

  return user.localId;
}

async function applyRateLimit(uid, env) {
  if (!env.ROUTE_RATE_LIMITER) {
    throw new HttpError(503, "Routing request limits are not configured.");
  }

  let result;
  try {
    result = await env.ROUTE_RATE_LIMITER.limit({ key: uid });
  } catch {
    throw new HttpError(503, "Routing is temporarily unavailable.");
  }
  if (!result?.success) {
    throw new HttpError(429, "Too many route requests. Please wait a moment and retry.");
  }
}

function normalizeOrsResponse(payload) {
  const feature = payload?.features?.find(
    candidate =>
      candidate?.geometry?.type === "LineString" &&
      Array.isArray(candidate.geometry.coordinates),
  );
  const summary = feature?.properties?.summary;
  const coordinates = feature?.geometry?.coordinates;

  if (
    !Array.isArray(coordinates) ||
    coordinates.length < 2 ||
    coordinates.length > MAX_ROUTE_POINTS ||
    !Number.isFinite(summary?.distance) ||
    summary.distance <= 0 ||
    !Number.isFinite(summary?.duration) ||
    summary.duration <= 0
  ) {
    throw new HttpError(502, "The walking route provider returned no usable route.");
  }

  const routeCoordinates = coordinates.map(point => {
    const [longitude, latitude] = point || [];
    if (
      !Number.isFinite(longitude) ||
      longitude < -180 ||
      longitude > 180 ||
      !Number.isFinite(latitude) ||
      latitude < -90 ||
      latitude > 90
    ) {
      throw new HttpError(502, "The walking route provider returned invalid geometry.");
    }
    return [longitude, latitude];
  });

  return {
    coordinates: routeCoordinates,
    distanceMeters: summary.distance,
    durationSeconds: summary.duration,
    attribution: ORS_ATTRIBUTION,
  };
}

async function getWalkingRoute(origin, destination, env) {
  if (!env.ORS_API_KEY || !env.ORS_DIRECTIONS_URL) {
    throw new HttpError(503, "Walking route service is not configured.");
  }

  let response;
  try {
    response = await fetch(`${env.ORS_DIRECTIONS_URL.replace(/\/+$/, "")}/geojson`, {
      method: "POST",
      headers: {
        Authorization: env.ORS_API_KEY,
        "Content-Type": "application/json",
        Accept: "application/geo+json",
      },
      body: JSON.stringify({
        coordinates: [
          [origin.longitude, origin.latitude],
          [destination.longitude, destination.latitude],
        ],
        instructions: false,
        geometry_simplify: false,
        units: "m",
      }),
    });
  } catch {
    throw new HttpError(502, "The walking route provider is unavailable.");
  }

  if (response.status === 404 || response.status === 400) {
    throw new HttpError(422, "No supported pedestrian route was found for these locations.");
  }
  if (response.status === 429) {
    throw new HttpError(503, "The walking route provider is busy. Please retry shortly.");
  }
  if (!response.ok) {
    throw new HttpError(502, "The walking route provider is unavailable.");
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new HttpError(502, "The walking route provider returned an invalid response.");
  }

  return normalizeOrsResponse(payload);
}

async function handleRequest(request, env) {
  const url = new URL(request.url);
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) {
    throw new HttpError(400, "HTTPS is required.");
  }
  if (url.pathname !== "/route") {
    throw new HttpError(404, "Endpoint not found.");
  }
  if (request.method !== "POST") {
    throw new HttpError(405, "Method not allowed.");
  }
  if (request.headers.has("Origin")) {
    throw new HttpError(403, "This endpoint is for authenticated mobile-app requests.");
  }

  const uid = await verifyFirebaseUser(request, env);
  const body = await readJsonBody(request);
  const { origin, destination } = validateRouteRequest(body, env);
  await applyRateLimit(uid, env);
  const route = await getWalkingRoute(origin, destination, env);

  return jsonResponse({ route }, 200);
}

export default {
  async fetch(request, env) {
    try {
      return await handleRequest(request, env);
    } catch (error) {
      if (error instanceof HttpError) {
        return jsonResponse({ error: error.message }, error.status);
      }
      return jsonResponse({ error: "Unable to calculate a walking route." }, 500);
    }
  },
};

export {
  haversineDistanceMeters,
  normalizeOrsResponse,
  validateRouteRequest,
};
