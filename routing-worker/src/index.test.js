import test from "node:test";
import assert from "node:assert/strict";
import worker, {
  normalizeOrsResponse,
  validateRouteRequest,
} from "./index.js";

const validBody = {
  origin: { latitude: 13.625, longitude: 123.182 },
  destination: { latitude: 13.626, longitude: 123.183 },
};

function envWithRateLimit(success = true) {
  return {
    FIREBASE_API_KEY: "test-firebase-key",
    FIREBASE_PROJECT_ID: "guideu-43064",
    ORS_API_KEY: "test-ors-key",
    ORS_DIRECTIONS_URL:
      "https://api.heigit.org/openrouteservice/v2/directions/foot-walking",
    MAX_ROUTE_DISTANCE_METERS: "50000",
    ROUTE_RATE_LIMITER: {
      limit: async () => ({ success }),
    },
  };
}

function orsFeature() {
  return {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        geometry: {
          type: "LineString",
          coordinates: [
            [123.182, 13.625],
            [123.1825, 13.6255],
            [123.183, 13.626],
          ],
        },
        properties: {
          summary: { distance: 152.4, duration: 119.7 },
        },
      },
    ],
  };
}

function authorizedRequest(body = validBody) {
  return new Request("https://guideu-routing.example.workers.dev/route", {
    method: "POST",
    headers: {
      Authorization: "Bearer test-firebase-id-token",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

test("validates coordinate bounds and maximum distance", () => {
  assert.throws(
    () => validateRouteRequest({ ...validBody, origin: { latitude: 91, longitude: 1 } }, envWithRateLimit()),
    /latitude is invalid/,
  );
  assert.throws(
    () =>
      validateRouteRequest(
        {
          origin: { latitude: 13.6, longitude: 123.1 },
          destination: { latitude: 14.2, longitude: 123.7 },
        },
        envWithRateLimit(),
      ),
    /outside the supported walking range/,
  );
});

test("normalizes actual ORS GeoJSON route geometry and measurements", () => {
  assert.deepEqual(normalizeOrsResponse(orsFeature()), {
    coordinates: [
      [123.182, 13.625],
      [123.1825, 13.6255],
      [123.183, 13.626],
    ],
    distanceMeters: 152.4,
    durationSeconds: 119.7,
    attribution: "openrouteservice · © OpenStreetMap contributors",
  });
});

test("authenticates, limits, and forwards walking-only routing requests", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.startsWith("https://identitytoolkit.googleapis.com/")) {
      assert.deepEqual(JSON.parse(init.body), { idToken: "test-firebase-id-token" });
      return Response.json({ users: [{ localId: "student-uid", disabled: false }] });
    }
    return Response.json(orsFeature());
  });

  const response = await worker.fetch(authorizedRequest(), envWithRateLimit());
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.route.distanceMeters, 152.4);
  assert.equal(result.route.durationSeconds, 119.7);
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /\/directions\/foot-walking\/geojson$/);
  assert.equal(calls[1].init.headers.Authorization, "test-ors-key");

  const orsRequestBody = JSON.parse(calls[1].init.body);
  assert.deepEqual(orsRequestBody.coordinates, [
    [123.182, 13.625],
    [123.183, 13.626],
  ]);
  assert.equal(orsRequestBody.instructions, false);
});

test("does not call ORS when the authenticated user exceeds the rate limit", async t => {
  let orsCalled = false;
  t.mock.method(globalThis, "fetch", async input => {
    if (String(input).startsWith("https://identitytoolkit.googleapis.com/")) {
      return Response.json({ users: [{ localId: "student-uid", disabled: false }] });
    }
    orsCalled = true;
    return Response.json(orsFeature());
  });

  const response = await worker.fetch(authorizedRequest(), envWithRateLimit(false));
  assert.equal(response.status, 429);
  assert.equal(orsCalled, false);
});

test("does not include coordinates in the no-route error response", async t => {
  t.mock.method(globalThis, "fetch", async input => {
    if (String(input).startsWith("https://identitytoolkit.googleapis.com/")) {
      return Response.json({ users: [{ localId: "student-uid", disabled: false }] });
    }
    return new Response("no route", { status: 404 });
  });

  const response = await worker.fetch(authorizedRequest(), envWithRateLimit());
  const body = await response.text();
  assert.equal(response.status, 422);
  assert.match(body, /No supported pedestrian route/);
  assert.equal(body.includes("13.625"), false);
  assert.equal(body.includes("123.182"), false);
});
