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
    return { message: text };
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

function buildRedirectUrl(rawUrl, clickId, sub1, sub2) {
  let target = String(rawUrl || "").trim();
  if (!target) return "";
  if (!/^https?:\/\//i.test(target)) {
    target = `https://${target}`;
  }

  target = target
    .replace(/\{click_id\}/gi, encodeURIComponent(clickId))
    .replace(/\{aff_click_id\}/gi, encodeURIComponent(clickId))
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
  } catch {
    const sep = target.includes("?") ? "&" : "?";
    return `${target}${sep}aff_click_id=${encodeURIComponent(clickId)}`;
  }
}

module.exports = async (req, res) => {
  if (req.method !== "GET") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  try {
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
    const partnerCodeInput = String(
      q.partner_code || q.u || q.user || q.user_code || ""
    ).trim();
    const offerCodeInput = String(
      q.offer_code || q.o || q.offer || q.slug || q.id || ""
    ).trim();
    const explicitOfferId = String(q.offer_id || "").trim();
    const explicitCreatorId = String(q.creator_id || "").trim();
    const shortlinkId = String(q.shortlink_id || "").trim();
    const slug = String(q.slug || q.sub1 || "").trim();
    const sub1 = String(q.sub1 || "").trim();
    const sub2 = String(q.sub2 || "").trim();

    let offerRow = null;
    if (isUuid(explicitOfferId)) {
      offerRow = await fetchFirstRow(
        `${SUPABASE_URL}/rest/v1/offers?id=eq.${encodeURIComponent(explicitOfferId)}&select=*&limit=1`,
        headers
      );
    }

    if (!offerRow && offerCodeInput) {
      const enc = encodeURIComponent(offerCodeInput);
      const urls = [
        `${SUPABASE_URL}/rest/v1/offers?offer_code=ilike.${enc}&select=*&limit=1`,
        `${SUPABASE_URL}/rest/v1/offers?code=ilike.${enc}&select=*&limit=1`,
        `${SUPABASE_URL}/rest/v1/offers?slug=ilike.${enc}&select=*&limit=1`
      ];
      if (isUuid(offerCodeInput)) {
        urls.unshift(`${SUPABASE_URL}/rest/v1/offers?id=eq.${enc}&select=*&limit=1`);
      }
      for (const u of urls) {
        const found = await fetchFirstRow(u, headers);
        if (found) {
          offerRow = found;
          break;
        }
      }
    }

    if (!offerRow && slug) {
      const slRow = await fetchFirstRow(
        `${SUPABASE_URL}/rest/v1/shortlinks?slug=ilike.${encodeURIComponent(slug)}&select=offer_code,partner_code&limit=1`,
        headers
      );
      if (slRow?.offer_code) {
        offerRow = await fetchFirstRow(
          `${SUPABASE_URL}/rest/v1/offers?offer_code=ilike.${encodeURIComponent(slRow.offer_code)}&select=*&limit=1`,
          headers
        );
      }
    }

    if (!offerRow) {
      offerRow = await fetchFirstRow(`${SUPABASE_URL}/rest/v1/offers?select=*&limit=1`, headers);
    }

    if (!offerRow) {
      return res.status(404).json({ success: false, error: "Offer not found" });
    }

    const rawOfferUrl = pickFirst(offerRow, [
      "tracking_url",
      "offer_url",
      "url",
      "target_url",
      "destination_url",
      "link"
    ]);

    if (!rawOfferUrl) {
      return res.status(400).json({ success: false, error: "Offer target URL missing" });
    }

    let profileRow = null;
    if (isUuid(explicitCreatorId)) {
      profileRow = await fetchFirstRow(
        `${SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(explicitCreatorId)}&select=id,partner_code&limit=1`,
        headers
      );
    }
    if (!profileRow && partnerCodeInput) {
      profileRow = await fetchFirstRow(
        `${SUPABASE_URL}/rest/v1/profiles?partner_code=ilike.${encodeURIComponent(partnerCodeInput)}&select=id,partner_code&limit=1`,
        headers
      );
    }
    if (!profileRow) {
      profileRow = await fetchFirstRow(`${SUPABASE_URL}/rest/v1/profiles?select=id,partner_code&limit=1`, headers);
    }

    const clickId =
      String(q.click_id || "").trim() ||
      `CLK_${Date.now()}_${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

    let assignmentRow = null;
    if (isUuid(offerRow?.id) && isUuid(profileRow?.id)) {
      assignmentRow = await fetchFirstRow(
        `${SUPABASE_URL}/rest/v1/assignments?offer_id=eq.${encodeURIComponent(offerRow.id)}&creator_id=eq.${encodeURIComponent(profileRow.id)}&select=id,creator_payout,network_payout&limit=1`,
        headers
      );
    }

    if (isUuid(offerRow?.id) && isUuid(profileRow?.id)) {
      const payoutVal = Number(
        assignmentRow?.creator_payout ??
          pickFirst(offerRow, ["creator_payout", "payout", "amount"]) ??
          0
      );
      const resolvedCode = String(profileRow.partner_code || partnerCodeInput || "").trim();

      await fetch(`${SUPABASE_URL}/rest/v1/clicks`, {
        method: "POST",
        headers: { ...headers, Prefer: "return=minimal" },
        body: JSON.stringify({
          click_id: clickId,
          offer_id: offerRow.id,
          creator_id: profileRow.id,
          assignment_id: isUuid(assignmentRow?.id) ? assignmentRow.id : null,
          is_unique: true,
          partner_code: resolvedCode || null,
          offer_code: pickFirst(offerRow, ["offer_code", "code", "slug"]) || offerCodeInput || null,
          slug: slug || null,
          partner_id: resolvedCode || null,
          user_code: resolvedCode || null,
          payout: Number.isFinite(payoutVal) ? payoutVal : 0,
          shortlink_id: shortlinkId || null
        })
      }).catch(() => {});
    }

    const finalRedirectUrl = buildRedirectUrl(rawOfferUrl, clickId, sub1, sub2);
    res.writeHead(302, { Location: finalRedirectUrl });
    return res.end();
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: "Redirect failed",
      details: err && err.message ? err.message : String(err)
    });
  }
};
