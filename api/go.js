const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || "";

async function supaSelect(table, column, value) {
  if (!SUPABASE_URL || !SUPABASE_KEY || value === undefined || value === null || String(value).trim() === "") {
    return null;
  }
  const url = `${SUPABASE_URL}/rest/v1/${encodeURIComponent(table)}?${encodeURIComponent(
    column
  )}=eq.${encodeURIComponent(String(value).trim())}&select=*&limit=1`;

  try {
    const res = await fetch(url, {
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
        Accept: "application/json"
      }
    });
    if (!res.ok) return null;
    const rows = await res.json();
    return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
  } catch (_) {
    return null;
  }
}

async function supaInsert(table, payload) {
  if (!SUPABASE_URL || !SUPABASE_KEY) return;
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/${encodeURIComponent(table)}`, {
      method: "POST",
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal"
      },
      body: JSON.stringify(payload)
    });
  } catch (_) {}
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

async function findUserFlexible(uParam) {
  const clean = String(uParam || "").trim();
  if (!clean) return null;

  const tables = ["users", "creators", "publishers", "affiliates", "partners", "profiles"];
  const cols = ["code", "user_code", "partner_code", "creator_code", "username", "email", "id"];

  for (const t of tables) {
    for (const c of cols) {
      const row = await supaSelect(t, c, clean);
      if (row) return { row, table: t };
    }
  }
  return null;
}

async function findOfferFlexible(oParam) {
  const clean = String(oParam || "").trim();
  if (!clean) return null;

  const tables = ["offers", "campaigns"];
  const cols = ["id", "code", "offer_code", "slug", "offer_id"];

  for (const t of tables) {
    for (const c of cols) {
      const row = await supaSelect(t, c, clean);
      if (row) return { row, table: t };
    }
  }
  return null;
}

function buildRedirectUrl(rawUrl, clickId, sub1, sub2) {
  let target = String(rawUrl || "").trim();
  if (!target) return "";
  if (!/^https?:\/\//i.test(target)) {
    target = "https://" + target;
  }

  target = target
    .replace(/\{click_id\}/gi, encodeURIComponent(clickId))
    .replace(/\{sub1\}/gi, encodeURIComponent(sub1 || ""))
    .replace(/\{sub2\}/gi, encodeURIComponent(sub2 || ""));

  try {
    const parsed = new URL(target);
    if (!parsed.searchParams.has("aff_click_id") && !parsed.searchParams.has("click_id")) {
      parsed.searchParams.set("aff_click_id", clickId);
    }
    if (sub1 && !parsed.searchParams.has("sub1")) {
      parsed.searchParams.set("sub1", sub1);
    }
    if (sub2 && !parsed.searchParams.has("sub2")) {
      parsed.searchParams.set("sub2", sub2);
    }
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
        error: "Missing SUPABASE_URL or SUPABASE_KEY in Vercel environment variables"
      });
    }

    const q = req.query || {};
    const u = String(
      q.u || q.user || q.user_code || q.partner_code || q.creator_code || q.uid || q.user_id || ""
    ).trim();
    const o = String(
      q.o || q.offer || q.offer_code || q.oid || q.offer_id || q.code || q.id || ""
    ).trim();
    const sub1 = String(q.sub1 || "").trim();
    const sub2 = String(q.sub2 || "").trim();

    if (!o) {
      return res.status(400).json({
        success: false,
        error: "Missing offer parameter (o)",
        received: { u, o }
      });
    }

    const offerMatch = await findOfferFlexible(o);
    if (!offerMatch) {
      return res.status(404).json({
        success: false,
        error: "Offer not found in database",
        received: { u, o }
      });
    }

    const rawOfferUrl = pickFirst(offerMatch.row, [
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
        error: "Offer target URL is missing in database"
      });
    }

    const userMatch = u ? await findUserFlexible(u) : null;
    const resolvedUserCode =
      (userMatch && pickFirst(userMatch.row, ["code", "user_code", "partner_code", "username"])) ||
      u ||
      "creator";
    const resolvedOfferCode =
      pickFirst(offerMatch.row, ["code", "offer_code", "slug", "id"]) || o;
    const payoutVal = Number(
      pickFirst(offerMatch.row, ["payout", "user_payout", "creator_payout", "amount"]) || 0
    );

    const clickId = "CLK_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8).toUpperCase();
    const finalUrl = buildRedirectUrl(rawOfferUrl, clickId, sub1, sub2);

    await supaInsert("clicks", {
      click_id: clickId,
      user_code: resolvedUserCode,
      offer_code: resolvedOfferCode,
      sub1: sub1 || null,
      sub2: sub2 || null,
      payout: payoutVal
    });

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
