const crypto = require("crypto");

const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const SUPABASE_KEY = (
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  ""
).trim();

function isUuid(val) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    String(val || "").trim()
  );
}

function parseJsonSafe(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function fetchFirstRow(url, headers) {
  try {
    const res = await fetch(url, { headers });
    if (!res.ok) return null;
    const data = parseJsonSafe(await res.text());
    return Array.isArray(data) && data.length > 0 ? data[0] : null;
  } catch {
    return null;
  }
}

function pickFirst(obj, keys) {
  if (!obj || typeof obj !== "object") return "";
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null && String(obj[key]).trim() !== "") {
      return String(obj[key]).trim();
    }
  }
  return "";
}

function attachClickId(rawUrl, clickId, sub1) {
  let target = String(rawUrl || "").trim();
  if (!/^https?:\/\//i.test(target)) target = `https://${target}`;

  target = target
    .replace(/\{click_id\}/gi, encodeURIComponent(clickId))
    .replace(/\{aff_click_id\}/gi, encodeURIComponent(clickId))
    .replace(/\{sub1\}/gi, encodeURIComponent(sub1 || ""));

  try {
    const u = new URL(target);
    if (!u.searchParams.has("aff_click_id") && !u.searchParams.has("click_id")) {
      u.searchParams.set("aff_click_id", clickId);
    }
    if (sub1 && !u.searchParams.has("sub1")) {
      u.searchParams.set("sub1", sub1);
    }
    return u.toString();
  } catch {
    const sep = target.includes("?") ? "&" : "?";
    return `${target}${sep}aff_click_id=${encodeURIComponent(clickId)}`;
  }
}

module.exports = async (req, res) => {
  if (req.method !== "GET") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return res.status(500).json({ success: false, error: "Missing Supabase env" });
  }

  const headers = {
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${SUPABASE_KEY}`,
    "Content-Type": "application/json",
    Accept: "application/json"
  };

  const q = req.query || {};
  const partnerCode = String(q.partner_code || q.u || q.user_code || "").trim();
  const offerCode = String(q.offer_code || q.o || q.offer || q.slug || "").trim();
  const explicitOfferId = String(q.offer_id || "").trim();
  const explicitCreatorId = String(q.creator_id || "").trim();
  const slug = String(q.slug || q.sub1 || "").trim();

  // 1. Shortlink से offer_code / partner_code निकालो (अगर मिला तो)
  let resolvedOfferCode = offerCode;
  let resolvedPartnerCode = partnerCode;
  let shortlinkRow = null;

  if (slug) {
    shortlinkRow = await fetchFirstRow(
      `${SUPABASE_URL}/rest/v1/shortlinks?select=id,slug,partner_code,offer_code,clicks_count&slug=ilike.${encodeURIComponent(slug)}&limit=1`,
      headers
    );
    if (shortlinkRow) {
      if (!resolvedOfferCode && shortlinkRow.offer_code) {
        resolvedOfferCode = String(shortlinkRow.offer_code).trim();
      }
      if (!resolvedPartnerCode && shortlinkRow.partner_code) {
        resolvedPartnerCode = String(shortlinkRow.partner_code).trim();
      }
      const nextCount = Number(shortlinkRow.clicks_count || 0) + 1;
      await fetch(
        `${SUPABASE_URL}/rest/v1/shortlinks?id=eq.${encodeURIComponent(shortlinkRow.id)}`,
        {
          method: "PATCH",
          headers: { ...headers, Prefer: "return=minimal" },
          body: JSON.stringify({ clicks_count: nextCount })
        }
      ).catch(() => {});
    }
  }

  // 2. Offer ढूँढो
  let offerRow = null;
  if (isUuid(explicitOfferId)) {
    offerRow = await fetchFirstRow(
      `${SUPABASE_URL}/rest/v1/offers?id=eq.${encodeURIComponent(explicitOfferId)}&select=*&limit=1`,
      headers
    );
  }
  if (!offerRow && resolvedOfferCode) {
    const enc = encodeURIComponent(resolvedOfferCode);
    for (const u of [
      `${SUPABASE_URL}/rest/v1/offers?offer_code=ilike.${enc}&select=*&limit=1`,
      `${SUPABASE_URL}/rest/v1/offers?code=ilike.${enc}&select=*&limit=1`,
      `${SUPABASE_URL}/rest/v1/offers?slug=ilike.${enc}&select=*&limit=1`
    ]) {
      offerRow = await fetchFirstRow(u, headers);
      if (offerRow) break;
    }
  }
  if (!offerRow) {
    offerRow = await fetchFirstRow(`${SUPABASE_URL}/rest/v1/offers?select=*&limit=1`, headers);
  }

  const targetUrl = pickFirst(offerRow, [
    "tracking_url",
    "offer_url",
    "url",
    "target_url",
    "destination_url",
    "link"
  ]);

  if (!targetUrl) {
    return res.status(404).json({ success: false, error: "Offer URL not found" });
  }

  // 3. Creator profile ढूँढो (clicks में creator_id NOT NULL है)
  let profileRow = null;
  if (isUuid(explicitCreatorId)) {
    profileRow = await fetchFirstRow(
      `${SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(explicitCreatorId)}&select=id,partner_code&limit=1`,
      headers
    );
  }
  if (!profileRow && resolvedPartnerCode) {
    profileRow = await fetchFirstRow(
      `${SUPABASE_URL}/rest/v1/profiles?partner_code=ilike.${encodeURIComponent(resolvedPartnerCode)}&select=id,partner_code&limit=1`,
      headers
    );
  }
  if (!profileRow) {
    profileRow = await fetchFirstRow(`${SUPABASE_URL}/rest/v1/profiles?select=id,partner_code&limit=1`, headers);
  }

  const clickId =
    String(q.click_id || "").trim() ||
    `CLK_${Date.now()}_${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

  // 4. Click insert करो (assignment न भी मिले तो भी click मिस न हो)
  if (isUuid(offerRow?.id) && isUuid(profileRow?.id)) {
    const assignmentRow = await fetchFirstRow(
      `${SUPABASE_URL}/rest/v1/assignments?offer_id=eq.${encodeURIComponent(offerRow.id)}&creator_id=eq.${encodeURIComponent(profileRow.id)}&select=id,creator_payout,network_payout&limit=1`,
      headers
    );
    const payoutNum = Number(
      assignmentRow?.creator_payout ??
        pickFirst(offerRow, ["creator_payout", "payout", "amount"]) ??
        0
    );
    const finalPartnerCode = String(profileRow.partner_code || resolvedPartnerCode || "").trim();

    await fetch(`${SUPABASE_URL}/rest/v1/clicks`, {
      method: "POST",
      headers: { ...headers, Prefer: "return=minimal" },
      body: JSON.stringify({
        click_id: clickId,
        offer_id: offerRow.id,
        creator_id: profileRow.id,
        assignment_id: isUuid(assignmentRow?.id) ? assignmentRow.id : null,
        is_unique: true,
        partner_code: finalPartnerCode || null,
        offer_code: pickFirst(offerRow, ["offer_code", "code", "slug"]) || resolvedOfferCode || null,
        slug: slug || null,
        partner_id: finalPartnerCode || null,
        user_code: finalPartnerCode || null,
        payout: Number.isFinite(payoutNum) ? payoutNum : 0,
        shortlink_id: shortlinkRow?.id ? String(shortlinkRow.id) : null
      })
    }).catch(() => {});
  }

  const redirectTo = attachClickId(targetUrl, clickId, slug || resolvedOfferCode);
  res.writeHead(302, { Location: redirectTo });
  return res.end();
};
      
