#!/usr/bin/env node
// Manage API keys for the agent API (/api/agent/v1/*).
//
//   node scripts/agent-keys.mjs create --name "seo-agent" [--modules renoweb,flawdits]
//   node scripts/agent-keys.mjs list
//   node scripts/agent-keys.mjs revoke <keyId>
//
// The full key is printed once, on create. Firestore stores only its SHA-256, in
// agentApiKeys/{keyId}; a lost key cannot be recovered, so revoke it and create
// another. Reads FIREBASE_SERVICE_ACCOUNT_KEY from .env.

import "dotenv/config";
import admin from "firebase-admin";
import cmsConfig from "../config/cms.json" with { type: "json" };
import { generateKey } from "../lib/agent/core.mjs";

const [command, ...rest] = process.argv.slice(2);
const flag = (name) => {
  const index = rest.indexOf(`--${name}`);
  return index === -1 ? undefined : rest[index + 1];
};

admin.initializeApp({
  credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY)),
});
const keys = admin.firestore().collection("agentApiKeys");

async function create() {
  const name = flag("name");
  if (!name || !/^[A-Za-z0-9 ._-]{2,60}$/.test(name)) {
    throw new Error('Pass --name "<label>" (2–60 letters, digits, space . _ -).');
  }
  const known = cmsConfig.modules.map((item) => item.id);
  const modules = (flag("modules") || "renoweb").split(",").map((item) => item.trim());
  const unknown = modules.filter((item) => !known.includes(item));
  if (unknown.length) throw new Error(`Unknown module(s): ${unknown.join(", ")}. Known: ${known.join(", ")}.`);

  const { keyId, key, hash } = generateKey();
  await keys.doc(keyId).create({
    name,
    hash,
    scopes: ["blogs:submit"],
    modules,
    active: true,
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
  });
  console.log(`Created key ${keyId} for "${name}" (modules: ${modules.join(", ")}).`);
  console.log("Store it now; it is not shown again:\n");
  console.log(key);
}

async function list() {
  const snapshot = await keys.get();
  if (snapshot.empty) return console.log("No agent keys.");
  for (const doc of snapshot.docs) {
    const data = doc.data();
    console.log(
      `${doc.id}  ${data.active ? "active " : "REVOKED"}  ${data.name}  modules=${data.modules.join(",")}  created=${data.createdAt}  lastUsed=${data.lastUsedAt || "never"}`,
    );
  }
}

async function revoke() {
  const keyId = rest[0];
  if (!keyId) throw new Error("Pass the keyId to revoke (see `list`).");
  await keys.doc(keyId).update({ active: false, revokedAt: new Date().toISOString() });
  console.log(`Revoked ${keyId}. Requests with it now get 401.`);
}

const commands = { create, list, revoke };
try {
  if (!commands[command]) throw new Error("Usage: agent-keys.mjs create|list|revoke");
  await commands[command]();
  process.exit(0);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
