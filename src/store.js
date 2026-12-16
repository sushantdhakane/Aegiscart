// In-memory store for the buildathon MVP.
// The data model mirrors the production schema (quote, checkout_intent,
// razorpay_order, payment, audit_event, policy_version, webhook_inbox) —
// see README "Production path" for what swaps in for Postgres/Redis.

const fs = require("fs");
const path = require("path");

const DEMO_CATALOG_PATH = path.join(__dirname, "..", "data", "catalog.json");
const loadDemoCatalog = () => JSON.parse(fs.readFileSync(DEMO_CATALOG_PATH, "utf-8"));

const db = {
  catalog: loadDemoCatalog(),
  catalogIsDemo: true,
  quotes: new Map(),
  checkoutIntents: new Map(),
  orders: new Map(),
  payments: new Map(),
  auditLog: [],
  webhookInbox: new Set(), // dedupe by event id
  reservations: new Map(), // sku -> reserved qty (in addition to catalog.stock consumed)
};

// ---- Policy (versioned) -----------------------------------------------
// A merchant-configured, human-editable policy. Any change bumps the
// version; every quote/decision records which version it was evaluated
// against so decisions stay explainable after the fact.
let policyCounter = 17;
db.policyVersion = `policy_${policyCounter}`;
db.policy = {
  allowed_action: "CREATE_ORDER",
  currency: "INR",
  max_order_amount_paise: 500000, // ₹5,000
  max_quantity_per_sku: 3,
  approved_promotions: ["bundle-mug-v2", "gift-wrap-v1", "bundle-protein-v1"],
  max_discount_percent: 20,
  quote_ttl_minutes: 10,
  require_verified_buyer: false, // demo default; flip on for a real deployment
  require_human_approval_above_paise: 300000, // ₹3,000
  deny_if_catalog_stale_minutes: 60 * 24 * 365, // relaxed for a static demo catalog
  paused: false, // emergency kill switch
};

/** Every policy edit — including the auto-update after a catalog swap — gets a fresh version string. */
function bumpPolicyVersion() {
  policyCounter += 1;
  db.policyVersion = `policy_${policyCounter}`;
  return db.policyVersion;
}

/**
 * Replace the live catalog with a merchant-supplied one (already validated
 * by src/catalog-admin.js). Stock reservations are reset since they're
 * counted against the old catalog's SKUs. Approved offers reset to "all of
 * the new catalog's promotions" — the merchant just defined them, so they're
 * trusted by default; policy.js still enforces the discount-percent cap.
 */
function replaceCatalog(newCatalog) {
  db.catalog = newCatalog;
  db.catalogIsDemo = false;
  db.reservations.clear();
  db.policy.approved_promotions = newCatalog.promotions.map((p) => p.id);
  bumpPolicyVersion();
}

/** Revert to the bundled demo catalog, re-read fresh from disk. */
function resetCatalogToDemo() {
  replaceCatalog(loadDemoCatalog());
  db.catalogIsDemo = true;
}

module.exports = { db, bumpPolicyVersion, replaceCatalog, resetCatalogToDemo };
