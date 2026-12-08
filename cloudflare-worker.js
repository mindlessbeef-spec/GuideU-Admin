const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

function isAllowedOrigin(origin, env) {
  if (typeof origin !== "string") {
    return false;
  }
  if (LOCAL_ORIGIN.test(origin)) {
    return true;
  }
  if (typeof env.ALLOWED_ORIGINS !== "string") {
    return false;
  }

  return env.ALLOWED_ORIGINS.split(",").some(allowedOrigin => {
    const configuredOrigin = allowedOrigin.trim();
    if (configuredOrigin !== origin) {
      return false;
    }

    try {
      const url = new URL(configuredOrigin);
      return url.protocol === "https:" && url.origin === configuredOrigin;
    } catch {
      return false;
    }
  });
}

function response(data, status, origin) {
  const headers = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  };

  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = "POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type";
    headers["Access-Control-Max-Age"] = "86400";
    headers["Vary"] = "Origin";
  }

  return new Response(JSON.stringify(data), { status, headers });
}

async function sha1Hex(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-1", bytes);

  return Array.from(new Uint8Array(digest))
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function verifyAdmin(request, env) {
  const authorization = request.headers.get("Authorization") || "";
  const match = authorization.match(/^Bearer (.+)$/i);
  if (!match) {
    return { status: 401, error: "Authentication required." };
  }
  if (!env.FIREBASE_API_KEY || !env.ADMIN_UID) {
    return { status: 500, error: "Worker authentication configuration is incomplete." };
  }

  const verifyResponse = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(env.FIREBASE_API_KEY)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken: match[1] }),
    }
  );

  if (!verifyResponse.ok) {
    console.error("Firebase token lookup failed.", { status: verifyResponse.status });
    return { status: 401, error: "Invalid or expired login session." };
  }

  const account = await verifyResponse.json();
  const user = account.users?.[0];
  if (!user || user.localId !== env.ADMIN_UID || user.disabled === true) {
    return { status: 403, error: "Administrator access required." };
  }

  return { user };
}

function getCloudinaryConfig(env) {
  const required = [
    "CLOUDINARY_CLOUD_NAME",
    "CLOUDINARY_API_KEY",
    "CLOUDINARY_API_SECRET",
    "CLOUDINARY_UPLOAD_PRESET",
  ];
  const missing = required.filter(name =>
    typeof env[name] !== "string" || !env[name].trim()
  );

  if (missing.length) {
    console.error("Missing Cloudinary Worker bindings:", missing);
    return null;
  }
  return {
    cloudName: env.CLOUDINARY_CLOUD_NAME,
    apiKey: env.CLOUDINARY_API_KEY,
    apiSecret: env.CLOUDINARY_API_SECRET,
    uploadPreset: env.CLOUDINARY_UPLOAD_PRESET,
  };
}

async function signUpload(env, origin) {
  const cloudinary = getCloudinaryConfig(env);
  if (!cloudinary) {
    return response({ error: "Worker configuration is incomplete." }, 500, origin);
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const stringToSign =
    `timestamp=${timestamp}` +
    `&upload_preset=${cloudinary.uploadPreset}` +
    cloudinary.apiSecret;
  const signature = await sha1Hex(stringToSign);

  return response({
    cloudName: cloudinary.cloudName,
    apiKey: cloudinary.apiKey,
    uploadPreset: cloudinary.uploadPreset,
    timestamp,
    signature,
  }, 200, origin);
}

async function deleteCloudinaryImage(request, env, origin) {
  const cloudinary = getCloudinaryConfig(env);
  if (!cloudinary) {
    return response({ error: "Worker configuration is incomplete." }, 500, origin);
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return response({ error: "A JSON publicId is required." }, 400, origin);
  }

  const publicId = payload?.publicId;
  if (
    typeof publicId !== "string"
    || !publicId
    || publicId.length > 255
    || !/^[A-Za-z0-9_./-]+$/.test(publicId)
  ) {
    return response({ error: "The Cloudinary publicId is invalid." }, 400, origin);
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const stringToSign = `public_id=${publicId}&timestamp=${timestamp}${cloudinary.apiSecret}`;
  const signature = await sha1Hex(stringToSign);
  const formData = new FormData();
  formData.append("public_id", publicId);
  formData.append("api_key", cloudinary.apiKey);
  formData.append("timestamp", String(timestamp));
  formData.append("signature", signature);

  const cloudinaryResponse = await fetch(
    `https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudinary.cloudName)}/image/destroy`,
    { method: "POST", body: formData }
  );

  let result;
  try {
    result = await cloudinaryResponse.json();
  } catch {
    console.error("Cloudinary returned an unreadable delete response.", {
      status: cloudinaryResponse.status,
    });
    return response({ error: "Cloudinary returned an unreadable delete response." }, 502, origin);
  }

  if (!cloudinaryResponse.ok) {
    console.error("Cloudinary image deletion failed.", {
      status: cloudinaryResponse.status,
      message: result.error?.message || "No error message returned",
    });
    return response({ error: "Cloudinary could not delete the office photo." }, 502, origin);
  }

  if (result.result !== "ok" && result.result !== "not found") {
    return response({ error: "Cloudinary did not confirm photo deletion." }, 502, origin);
  }

  return response({ deleted: true }, 200, origin);
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    if (!isAllowedOrigin(origin, env)) {
      return response({ error: "Origin not allowed." }, 403, null);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Authorization, Content-Type",
          "Access-Control-Max-Age": "86400",
          "Vary": "Origin",
        },
      });
    }

    const url = new URL(request.url);
    if (url.pathname !== "/sign" && url.pathname !== "/delete") {
      return response({ error: "Endpoint not found." }, 404, origin);
    }
    if (request.method !== "POST") {
      return response({ error: "Method not allowed." }, 405, origin);
    }

    try {
      const authentication = await verifyAdmin(request, env);
      if (authentication.error) {
        return response({ error: authentication.error }, authentication.status, origin);
      }

      if (url.pathname === "/sign") {
        return await signUpload(env, origin);
      }
      return await deleteCloudinaryImage(request, env, origin);
    } catch (error) {
      console.error("Cloudinary Worker request failed.", {
        message: error.message || "Unknown Worker error",
      });
      return response({ error: "Unable to process the Cloudinary request." }, 500, origin);
    }
  },
};
