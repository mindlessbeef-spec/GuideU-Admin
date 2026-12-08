"use strict";

const { getAuth } = require("firebase-admin/auth");
const { initializeApp } = require("firebase-admin/app");
const { logger } = require("firebase-functions");
const { HttpsError, onCall } = require("firebase-functions/v2/https");

initializeApp();

const ADMIN_UID = "oYJ7iSsUBnOQ22YoPGFzEzohQWg2";
const ADMIN_EMAIL = "admin@guideu.local";

exports.listGuideUUsers = onCall({ region: "us-central1" }, async request => {
  if (!request.auth || request.auth.uid !== ADMIN_UID) {
    throw new HttpsError(
      "permission-denied",
      "Only the authorized GuideU administrator can list user accounts."
    );
  }

  try {
    const users = [];
    let pageToken;

    do {
      const page = await getAuth().listUsers(1000, pageToken);
      for (const user of page.users) {
        if (
          user.uid === ADMIN_UID
          || user.email?.toLowerCase() === ADMIN_EMAIL
        ) {
          continue;
        }

        users.push({
          uid: user.uid,
          displayName: user.displayName || "",
          email: user.email || "",
          emailVerified: user.emailVerified,
          disabled: user.disabled,
          createdAt: user.metadata.creationTime || null,
          lastSignInAt: user.metadata.lastSignInTime || null
        });
      }

      pageToken = page.pageToken;
    } while (pageToken);

    return { users };
  } catch (error) {
    logger.error("Could not list Firebase Authentication users.", error);
    throw new HttpsError(
      "internal",
      "Unable to retrieve Firebase Authentication users."
    );
  }
});
