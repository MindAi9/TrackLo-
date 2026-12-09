const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || "";

async function fetchFirstRow(url) {
  if (!SUPABASE_URL || !SUPABASE_KEY) return null;
  try {
    const res = await fetch(url, {
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
        Accept: "application/json"
      }
    });
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data) && data.length > 0 ? data[0] : null;
  } catch (_) {
    return null;
  }
}

function pickFirst(obj, keys) {
  if (!obj || typeof obj !== "object") return "";
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null && String(obj[k]).trim() !== "") {
      return String(obj[k]).trim();
    }
  }
  return "";
}

function buildRedirectUrl(rawUrl, clickId, sub1, sub2) {
  let target = String(rawUrl || "").trim();
  if (!target) return "";
  if (!/^https?:\/\//i.test(target)) target = "https://" + target;

  target = target
    .replace(/\{click_id\}/gi, encodeURIComponent(clickId))
    .replace(/\{sub1\}/gi, encodeURIComponent(sub1 || ""))
    .replace(/\{sub2\}/gi, encodeURIComponent(sub2 || ""));

  try {
    const parsed = new URL(target);
    if (!parsed.searchParams.has("aff_click_id") && !parsed.searchParams.has("click_id")) {
      parsed.searchParams.set("aff_click_id", clickId);
    }
    if (sub1 && !parsed.searchParams.has("sub1")) parsed.searchParams.set("sub1", sub1);
    if (sub2 && !parsed.searchParams.has("sub2")) parsed.searchParams.set("sub2", sub2);
    return parsed.toString();
  } catch (_) {
    const sep = target.includes("?") ? "&" : "?";
    return `${target}${sep}aff_click_id=${encodeURIComponent(clickId)}`;
  }
}

module.exports = async (req, res) => {
  try {
    if (!SUPABASE_URL || !SUPABASE_KEY) {
      return res.status(500).json({
        success: false,
        error: "Missing SUPABASE_URL or SUPABASE_KEY in Vercel env"
      });
    }

    const q = req.query || {};
    const u = String(q.u || q.user || q.user_code || q.partner_code || "").trim();
    const o = String(q.o || q.offer || q.offer_code || q.slug || q.id || "").trim();
    const sub1 = String(q.sub1 || "").trim();
    const sub2 = String(q.sub2 || "").trim();

    if (!o) {
      return res.status(400).json({ success: false, error: "Missing offer parameter (o)" });
    }

    const encO = encodeURIComponent(o);
    const encU = encodeURIComponent(u);

    const offerQueries = [
      fetchFirstRow(`${SUPABASE_URL}/rest/v1/offers?offer_code=eq.${encO}&select=*&limit=1`),
      fetchFirstRow(`${SUPABASE_URL}/rest/v1/offers?code=eq.${encO}&select=*&limit=1`),
      fetchFirstRow(`${SUPABASE_URL}/rest/v1/offers?slug=eq.${encO}&select=*&limit=1`),
      fetchFirstRow(`${SUPABASE_URL}/rest/v1/campaigns?code=eq.${encO}&select=*&limit=1`)
    ];

    if (/^\d+$/.test(o)) {
      offerQueries.unshift(
        fetchFirstRow(`${SUPABASE_URL}/rest/v1/offers?id=eq.${encO}&select=*&limit=1`)
      );
    }

    const userPromise = u
      ? fetchFirstRow(
          `${SUPABASE_URL}/rest/v1/users?or=(code.eq.${encU},user_code.eq.${encU},partner_code.eq.${encU},username.eq.${encU})&select=*&limit=1`
        )
      : Promise.resolve(null);

    const [offerResults, userRow] = await Promise.all([
      Promise.all(offerQueries),
      userPromise
    ]);

    const offerRow = offerResults.find(Boolean) || null;

    if (!offerRow) {
      return res.status(404).json({
        success: false,
        error: "Offer not found",
        received: { u, o }
      });
    }

    const rawOfferUrl = pickFirst(offerRow, [
      "url",
      "offer_url",
      "target_url",
      "destination_url",
      "tracking_url",
      "link"
    ]);

    if (!rawOfferUrl) {
      return res.status(400).json({
        success: false,
        error: "Offer target URL is missing"
      });
    }

    const clickId = "CLK_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8).toUpperCase();
    const finalUrl = buildRedirectUrl(rawOfferUrl, clickId, sub1, sub2);

    const resolvedUserCode =
      (userRow && pickFirst(userRow, ["code", "user_code", "partner_code", "username"])) ||
      u ||
      "creator";
    const resolvedOfferCode =
      pickFirst(offerRow, ["offer_code", "code", "slug", "id"]) || o;
    const payoutVal = Number(
      pickFirst(offerRow, ["payout", "user_payout", "creator_payout", "amount"]) || 0
    );

    const clickPayload = {
      click_id: clickId,
      user_code: resolvedUserCode,
      offer_code: resolvedOfferCode,
      sub1: sub1 || null,
      sub2: sub2 || null,
      payout: payoutVal
    };

    if (userRow?.id) clickPayload.creator_id = userRow.id;
    if (offerRow?.id) clickPayload.offer_id = offerRow.id;

    try {
      await fetch(`${SUPABASE_URL}/rest/v1/clicks`, {
        method: "POST",
        headers: {
          apikey: SUPABASE_KEY,
          Authorization: `Bearer ${SUPABASE_KEY}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal"
        },
        body: JSON.stringify(clickPayload)
      });
    } catch (_) {}

    res.writeHead(302, { Location: finalUrl });
    return res.end();
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: "Server error in /api/go",
      details: err && err.message ? err.message : String(err)
    });
  }
};
