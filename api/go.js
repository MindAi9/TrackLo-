const crypto = require("crypto");

const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const SUPABASE_KEY = (
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  ""
).trim();

const BOT_UA_RE =
  /bot|crawler|spider|slurp|facebookexternalhit|whatsapp|telegrambot|discordbot|linkedinbot|embedly|headless/i;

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
  const offerCode = String(q.offer_code || q.o || q.offer || "").trim();
  const explicitOfferId = String(q.offer_id || "").trim();
  const explicitCreatorId = String(q.creator_id || "").trim();
  const slug = String(q.slug || q.sub1 || "").trim();
  const ua = String(req.headers["user-agent"] || "");
  const isPreview = String(q.preview || "") === "1" || BOT_UA_RE.test(ua);

  let resolvedOfferCode = offerCode;
  let resolvedPartnerCode = partnerCode;
  let shortlinkRow = null;

  if (slug) {
    shortlinkRow = await fetchFirstRow(
      `${SUPABASE_URL}/rest/v1/shortlinks?select=id,slug,partner_code,offer_code,is_active&slug=ilike.${encodeURIComponent(slug)}&limit=1`,
      headers
    );
    if (shortlinkRow && shortlinkRow.is_active === false) {
      return res.status(410).json({ success: false, error: "Shortlink is inactive" });
    }
    if (shortlinkRow) {
      if (!resolvedOfferCode && shortlinkRow.offer_code) {
        resolvedOfferCode = String(shortlinkRow.offer_code).trim();
      }
      if (!resolvedPartnerCode && shortlinkRow.partner_code) {
        resolvedPartnerCode = String(shortlinkRow.partner_code).trim();
      }
    }
  }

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

  const targetUrl = pickFirst(offerRow, [
    "tracking_url",
    "offer_url",
    "url",
    "target_url",
    "destination_url",
    "link"
  ]);

  if (!offerRow || !targetUrl) {
    return res.status(404).json({ success: false, error: "Offer not found or inactive" });
  }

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

  const clickId =
    String(q.click_id || "").trim() ||
    `CLK_${Date.now()}_${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

  if (!isPreview && isUuid(offerRow?.id) && isUuid(profileRow?.id)) {
    const assignmentRow = await fetchFirstRow(
      `${SUPABASE_URL}/rest/v1/assignments?offer_id=eq.${encodeURIComponent(offerRow.id)}&creator_id=eq.${encodeURIComponent(profileRow.id)}&select=id,creator_payout,network_payout,status&limit=1`,
      headers
    );

    const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "")
      .split(",")[0]
      .trim();
    const visitorHash = crypto
      .createHash("sha256")
      .update(`${ip}|${ua}|${offerRow.id}|${profileRow.id}`)
      .digest("hex")
      .slice(0, 32);

    const existingVisitor = await fetchFirstRow(
      `${SUPABASE_URL}/rest/v1/clicks?visitor_hash=eq.${encodeURIComponent(visitorHash)}&offer_id=eq.${encodeURIComponent(offerRow.id)}&select=id&limit=1`,
      headers
    );

    const payoutNum = Number(
      assignmentRow?.creator_payout ??
        pickFirst(offerRow, ["creator_payout", "payout", "amount"]) ??
        0
    );
    const finalPartnerCode = String(profileRow.partner_code || resolvedPartnerCode || "").trim();

    await fetch(`${SUPABASE_URL}/rest/v1/clicks?on_conflict=click_id`, {
      method: "POST",
      headers: {
        ...headers,
        Prefer: "resolution=ignore-duplicates,return=minimal"
      },
      body: JSON.stringify({
        click_id: clickId,
        offer_id: offerRow.id,
        creator_id: profileRow.id,
        assignment_id: isUuid(assignmentRow?.id) ? assignmentRow.id : null,
        visitor_hash: visitorHash,
        is_unique: !existingVisitor,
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
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.writeHead(302, { Location: redirectTo });
  return res.end();
};
