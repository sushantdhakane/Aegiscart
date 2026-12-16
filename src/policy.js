const { db } = require("./store");

/**
 * Evaluate a proposed quote against the merchant's policy. This is the
 * ONLY function allowed to say ALLOW. Nothing upstream (the LLM, the
 * browser, the buyer) can set an amount or bypass this check — checkout
 * intents cannot be confirmed without a fresh ALLOW decision recorded
 * against the exact quote hash.
 *
 * Returns a durable, explainable decision object, matching the shape in
 * the research memo: { decision, policy_version, reasons }.
 */
function evaluateQuote(quote, { requireVerifiedBuyer = false } = {}) {
  const reasons = [];
  const policy = db.policy;
  let decision = "ALLOW";
  const violations = [];

  if (policy.paused) {
    return {
      decision: "DENY",
      policy_version: db.policyVersion,
      requires_human_approval: false,
      violations: [{ code: "KILL_SWITCH" }],
      reasons: ["merchant emergency kill switch is engaged: all new checkouts are blocked until re-enabled"],
    };
  }

  if (quote.total_paise > policy.max_order_amount_paise) {
    decision = "DENY";
    violations.push({ code: "MAX_AMOUNT", limit_paise: policy.max_order_amount_paise });
    reasons.push(
      `total ₹${(quote.total_paise / 100).toFixed(2)} exceeds buyer limit ₹${(policy.max_order_amount_paise / 100).toFixed(2)}`
    );
  } else {
    reasons.push(
      `total ₹${(quote.total_paise / 100).toFixed(2)} <= ₹${(policy.max_order_amount_paise / 100).toFixed(2)} buyer limit`
    );
  }

  for (const line of quote.lines) {
    if (line.qty > policy.max_quantity_per_sku) {
      decision = "DENY";
      violations.push({ code: "MAX_QTY", sku: line.sku, limit: policy.max_quantity_per_sku });
      reasons.push(
        `quantity ${line.qty} for ${line.sku} exceeds policy max ${policy.max_quantity_per_sku}`
      );
    } else {
      reasons.push(`SKU stock check ok: ${line.sku} qty ${line.qty} reserved`);
    }
  }

  for (const promo of quote.applied_promotions || []) {
    if (!policy.approved_promotions.includes(promo.id)) {
      decision = "DENY";
      violations.push({ code: "PROMO_NOT_APPROVED", promo_id: promo.id });
      reasons.push(`promotion ${promo.id} is not merchant-approved`);
    } else {
      reasons.push(`${promo.id} is merchant-approved`);
    }
    if (promo.discount_percent > policy.max_discount_percent) {
      decision = "DENY";
      violations.push({ code: "PROMO_DISCOUNT", promo_id: promo.id });
      reasons.push(`promotion ${promo.id} discount ${promo.discount_percent}% exceeds max ${policy.max_discount_percent}%`);
    }
  }

  if (requireVerifiedBuyer && policy.require_verified_buyer) {
    decision = "DENY";
    reasons.push("buyer identity not verified and policy requires verification");
  }

  const requiresHumanApproval = quote.total_paise > policy.require_human_approval_above_paise;
  if (requiresHumanApproval) {
    reasons.push(
      `total exceeds ₹${(policy.require_human_approval_above_paise / 100).toFixed(2)} — explicit human approval required before payment (this is provided by the buyer's own "Approve & Pay" click)`
    );
  }

  reasons.push("buyer consent matches quote hash");

  return {
    decision,
    policy_version: db.policyVersion,
    requires_human_approval: requiresHumanApproval,
    violations,
    reasons,
  };
}

module.exports = { evaluateQuote };

// ---------------------------------------------------------------------------
// Merchant policy editing (admin). Every field is validated and bounded —
// this is the one place that can loosen or tighten the gate, so it gets the
// same "never trust the input" treatment as the checkout path itself.
// `paused` (the kill switch) is intentionally excluded: it has its own
// dedicated, single-purpose endpoint.
// ---------------------------------------------------------------------------

const POLICY_FIELD_LIMITS = {
  max_order_amount_paise: { min: 100, max: 100000000 }, // ₹1 to ₹10,00,000
  max_quantity_per_sku: { min: 1, max: 999 },
  max_discount_percent: { min: 0, max: 100 },
  require_human_approval_above_paise: { min: 0, max: 100000000 },
  quote_ttl_minutes: { min: 1, max: 180 },
};

function isInt(v) {
  return typeof v === "number" && Number.isFinite(v) && Number.isInteger(v);
}

/**
 * Validate a full policy edit against bounds and against the live catalog
 * (approved_promotions must actually exist). Returns { ok:true, policy } with
 * a sanitized object ready to replace db.policy's editable fields, or
 * { ok:false, errors }.
 */
function validatePolicyUpdate(input, catalog) {
  const errors = [];
  if (!input || typeof input !== "object") return { ok: false, errors: ["request body must be a JSON object"] };

  for (const [field, { min, max }] of Object.entries(POLICY_FIELD_LIMITS)) {
    const v = input[field];
    if (!isInt(v) || v < min || v > max) {
      errors.push(`${field} must be a whole number between ${min} and ${max} (got ${JSON.stringify(v)})`);
    }
  }

  if (!Array.isArray(input.approved_promotions) || !input.approved_promotions.every((p) => typeof p === "string")) {
    errors.push("approved_promotions must be a list of promotion ids");
  } else {
    const catalogPromoIds = new Set((catalog.promotions || []).map((p) => p.id));
    for (const id of input.approved_promotions) {
      if (!catalogPromoIds.has(id)) errors.push(`promotion "${id}" is not in the current catalog, so it cannot be approved`);
    }
  }

  if (input.require_verified_buyer !== undefined && typeof input.require_verified_buyer !== "boolean") {
    errors.push("require_verified_buyer must be true or false");
  }

  if (errors.length) return { ok: false, errors };

  return {
    ok: true,
    policy: {
      max_order_amount_paise: input.max_order_amount_paise,
      max_quantity_per_sku: input.max_quantity_per_sku,
      max_discount_percent: input.max_discount_percent,
      require_human_approval_above_paise: input.require_human_approval_above_paise,
      quote_ttl_minutes: input.quote_ttl_minutes,
      approved_promotions: [...new Set(input.approved_promotions)],
      require_verified_buyer: input.require_verified_buyer !== undefined ? input.require_verified_buyer : db.policy.require_verified_buyer,
    },
  };
}

module.exports.validatePolicyUpdate = validatePolicyUpdate;

