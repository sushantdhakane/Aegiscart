// Validates a merchant-supplied catalog before it is allowed to replace the
// live one. Every field the rest of the app relies on (quote.js, policy.js,
// the agent) is checked here first — a malformed catalog must be rejected
// with a clear reason, never allowed to crash pricing or stock logic.

const MAX_SKUS = 500;
let customVersionCounter = 0; // readable auto-names (custom_1, custom_2…) when a catalog does not name its own version
const MAX_PROMOTIONS = 50;

function isNonEmptyString(v) {
  return typeof v === "string" && v.trim().length > 0 && v.length <= 200;
}
function isNonNegInt(v) {
  return typeof v === "number" && Number.isFinite(v) && Number.isInteger(v) && v >= 0;
}
function isPosInt(v) {
  return isNonNegInt(v) && v > 0;
}

/**
 * Returns { ok:true, catalog } with defaults filled in, or { ok:false, errors }.
 * Never throws — any shape of bad input results in a rejection with reasons.
 */
function validateCatalog(raw) {
  const errors = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["catalog must be a JSON object"] };
  }

  // ---- merchant ----
  const m = raw.merchant;
  if (!m || typeof m !== "object") {
    errors.push("merchant object is required (id, name)");
  } else {
    if (!isNonEmptyString(m.id)) errors.push("merchant.id must be a non-empty string");
    if (!isNonEmptyString(m.name)) errors.push("merchant.name must be a non-empty string");
    if (m.delivery_promise_days !== undefined && !isPosInt(m.delivery_promise_days)) {
      errors.push("merchant.delivery_promise_days must be a positive whole number of days");
    }
  }

  // ---- SKUs ----
  if (!Array.isArray(raw.skus) || raw.skus.length === 0) {
    errors.push("skus must be a non-empty array");
  } else if (raw.skus.length > MAX_SKUS) {
    errors.push(`skus has ${raw.skus.length} items; the limit is ${MAX_SKUS}`);
  } else {
    const seenIds = new Set();
    raw.skus.forEach((s, i) => {
      const where = `skus[${i}]`;
      if (!s || typeof s !== "object") { errors.push(`${where} must be an object`); return; }
      if (!isNonEmptyString(s.id)) errors.push(`${where}.id must be a non-empty string`);
      else if (seenIds.has(s.id)) errors.push(`${where}.id "${s.id}" is duplicated — SKU ids must be unique`);
      else seenIds.add(s.id);
      if (!isNonEmptyString(s.title)) errors.push(`${where}.title must be a non-empty string`);
      if (!isNonEmptyString(s.category)) errors.push(`${where}.category must be a non-empty string`);
      if (!isPosInt(s.price_paise)) errors.push(`${where}.price_paise must be a positive whole number (price in paise, e.g. ₹10 = 1000)`);
      if (!isNonNegInt(s.stock)) errors.push(`${where}.stock must be zero or a positive whole number`);
      if (s.tags !== undefined && (!Array.isArray(s.tags) || !s.tags.every((t) => typeof t === "string"))) {
        errors.push(`${where}.tags must be a list of strings if provided`);
      }
    });
  }

  // ---- promotions (optional) ----
  const skuIds = new Set((Array.isArray(raw.skus) ? raw.skus : []).map((s) => s && s.id));
  let promotions = [];
  if (raw.promotions !== undefined) {
    if (!Array.isArray(raw.promotions)) {
      errors.push("promotions must be an array if provided");
    } else if (raw.promotions.length > MAX_PROMOTIONS) {
      errors.push(`promotions has ${raw.promotions.length} items; the limit is ${MAX_PROMOTIONS}`);
    } else {
      const seenPromoIds = new Set();
      raw.promotions.forEach((p, i) => {
        const where = `promotions[${i}]`;
        if (!p || typeof p !== "object") { errors.push(`${where} must be an object`); return; }
        if (!isNonEmptyString(p.id)) errors.push(`${where}.id must be a non-empty string`);
        else if (seenPromoIds.has(p.id)) errors.push(`${where}.id "${p.id}" is duplicated — promotion ids must be unique`);
        else seenPromoIds.add(p.id);
        if (!isNonEmptyString(p.trigger_category)) errors.push(`${where}.trigger_category must be a non-empty string`);
        if (!isNonEmptyString(p.offer_sku)) errors.push(`${where}.offer_sku must be a non-empty string`);
        else if (!skuIds.has(p.offer_sku)) errors.push(`${where}.offer_sku "${p.offer_sku}" does not match any SKU id in this catalog`);
        if (typeof p.discount_percent !== "number" || p.discount_percent < 0 || p.discount_percent > 100) {
          errors.push(`${where}.discount_percent must be a number between 0 and 100`);
        }
      });
      promotions = raw.promotions;
    }
  }

  // ---- tax / delivery (optional, defaulted) ----
  let gstPercent = 0;
  if (raw.tax !== undefined) {
    if (!raw.tax || typeof raw.tax !== "object" || typeof raw.tax.gst_percent !== "number" || raw.tax.gst_percent < 0 || raw.tax.gst_percent > 100) {
      errors.push("tax.gst_percent must be a number between 0 and 100 if tax is provided");
    } else gstPercent = raw.tax.gst_percent;
  }
  let deliveryFeePaise = 0;
  if (raw.delivery_fee_paise !== undefined) {
    if (!isNonNegInt(raw.delivery_fee_paise)) errors.push("delivery_fee_paise must be zero or a positive whole number of paise");
    else deliveryFeePaise = raw.delivery_fee_paise;
  }
  let freeDeliveryThresholdPaise = 0;
  if (raw.free_delivery_threshold_paise !== undefined) {
    if (!isNonNegInt(raw.free_delivery_threshold_paise)) errors.push("free_delivery_threshold_paise must be zero or a positive whole number of paise");
    else freeDeliveryThresholdPaise = raw.free_delivery_threshold_paise;
  }

  if (errors.length) return { ok: false, errors };

  const catalog = {
    merchant: {
      id: m.id,
      name: m.name,
      category: isNonEmptyString(m.category) ? m.category : "general",
      return_policy: isNonEmptyString(m.return_policy) ? m.return_policy : "Contact the merchant for the return policy.",
      delivery_promise_days: m.delivery_promise_days || 5,
    },
    catalog_version: isNonEmptyString(raw.catalog_version) ? raw.catalog_version : `custom_${++customVersionCounter}`,
    catalog_generated_at: new Date().toISOString(),
    skus: raw.skus.map((s) => ({
      id: s.id,
      title: s.title,
      category: s.category,
      price_paise: s.price_paise,
      stock: s.stock,
      tags: Array.isArray(s.tags) ? s.tags : [],
    })),
    promotions: promotions.map((p) => ({
      id: p.id,
      type: isNonEmptyString(p.type) ? p.type : "cross_sell",
      trigger_category: p.trigger_category,
      offer_sku: p.offer_sku,
      discount_percent: p.discount_percent,
      pitch: isNonEmptyString(p.pitch) ? p.pitch : `Add ${p.offer_sku} at ${p.discount_percent}% off`,
    })),
    tax: { gst_percent: gstPercent },
    delivery_fee_paise: deliveryFeePaise,
    free_delivery_threshold_paise: freeDeliveryThresholdPaise,
  };

  return { ok: true, catalog };
}

module.exports = { validateCatalog };
