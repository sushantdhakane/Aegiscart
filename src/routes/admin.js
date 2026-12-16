const express = require("express");
const { db, replaceCatalog, resetCatalogToDemo, bumpPolicyVersion } = require("../store");
const audit = require("../audit");
const { validatePolicyUpdate } = require("../policy");
const { validateCatalog } = require("../catalog-admin");

const router = express.Router();

router.get("/policy", (req, res) => {
  res.json({ policy_version: db.policyVersion, policy: db.policy });
});

/**
 * Emergency kill switch. The policy engine checks this flag first, so it takes
 * effect on the very next request. In-flight orders are unaffected; only NEW
 * checkout approvals are blocked. (Demo has no auth; production would sit
 * behind merchant RBAC.)
 */
router.post("/pause", (req, res) => {
  db.policy.paused = Boolean((req.body || {}).paused);
  audit.appendEvent({
    type: db.policy.paused ? "merchant.kill_switch_engaged" : "merchant.kill_switch_released",
    actor: "merchant_admin",
    correlationId: "admin",
    data: { paused: db.policy.paused },
    reasons: [db.policy.paused ? "merchant halted all new checkouts" : "merchant re-enabled checkouts"],
  });
  res.json({ paused: db.policy.paused });
});

/**
 * Edit the merchant's spending limits. Every field is re-validated here —
 * this endpoint is just as capable of causing financial harm as the checkout
 * path, so it gets the same "never trust the input" treatment. The kill
 * switch (`paused`) is deliberately not editable through this route.
 */
router.post("/policy", (req, res) => {
  const result = validatePolicyUpdate(req.body, db.catalog);
  if (!result.ok) {
    return res.status(422).json({ error: "invalid_policy", details: result.errors });
  }

  const before = { ...db.policy };
  Object.assign(db.policy, result.policy);
  const version = bumpPolicyVersion();

  const changed = Object.keys(result.policy).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(db.policy[k]));
  audit.appendEvent({
    type: "merchant.policy_updated",
    actor: "merchant_admin",
    correlationId: "admin",
    data: { policy_version: version, changed_fields: changed, policy: db.policy },
    reasons: changed.length
      ? changed.map((k) => `${k}: ${JSON.stringify(before[k])} → ${JSON.stringify(db.policy[k])}`)
      : ["policy saved with no effective change"],
  });

  res.json({ policy_version: version, policy: db.policy });
});

/** Current catalog, plus whether it's still the bundled demo one. */
router.get("/catalog", (req, res) => {
  res.json({ catalog: db.catalog, is_demo: db.catalogIsDemo });
});

/**
 * Replace the live catalog with a merchant-supplied one. Rejected outright on
 * any validation failure — a bad catalog must never reach quote/pricing code.
 * Stock reservations reset and previously-approved offers are replaced with
 * the new catalog's own promotions (see store.replaceCatalog).
 */
router.post("/catalog", (req, res) => {
  const result = validateCatalog((req.body || {}).catalog);
  if (!result.ok) {
    return res.status(422).json({ error: "invalid_catalog", details: result.errors });
  }

  replaceCatalog(result.catalog);
  audit.appendEvent({
    type: "merchant.catalog_replaced",
    actor: "merchant_admin",
    correlationId: "admin",
    data: {
      catalog_version: result.catalog.catalog_version,
      merchant: result.catalog.merchant.name,
      sku_count: result.catalog.skus.length,
      promotion_count: result.catalog.promotions.length,
      policy_version: db.policyVersion,
    },
    reasons: [
      "merchant uploaded a new catalog — stock reservations were reset",
      `${result.catalog.promotions.length} promotion(s) from the new catalog are approved by default`,
    ],
  });

  res.json({ ok: true, catalog_version: result.catalog.catalog_version, sku_count: result.catalog.skus.length, promotion_count: result.catalog.promotions.length });
});

/** Revert to the bundled demo catalog (kept available for demos per the product spec). */
router.post("/catalog/reset", (req, res) => {
  resetCatalogToDemo();
  audit.appendEvent({
    type: "merchant.catalog_reset_to_demo",
    actor: "merchant_admin",
    correlationId: "admin",
    data: { catalog_version: db.catalog.catalog_version, policy_version: db.policyVersion },
    reasons: ["merchant reverted to the bundled demo catalog"],
  });
  res.json({ ok: true, catalog: db.catalog });
});

module.exports = router;
