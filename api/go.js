import { createClient } from "@supabase/supabase-js";

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY
);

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

  const candidateTables = ["users", "creators", "publishers", "affiliates", "partners", "profiles"];
  const candidateCols = ["code", "user_code", "partner_code", "creator_code", "username", "email", "id"];

  for (const table of candidateTables) {
    for (const col of candidateCols) {
      try {
        const { data, error } = await supabase
          .from(table)
          .select("*")
          .eq(col, clean)
          .limit(1);

        if (!error && Array.isArray(data) && data.length > 0) {
          return { row: data[0], table };
        }
      } catch (_) {
        // try next column/table
      }
    }
  }
  return null;
}

async function findOfferFlexible(oParam) {
  const clean = String(oParam || "").trim();
  if (!clean) return null;

  const candidateTables = ["offers", "campaigns"];
  const candidateCols = ["code", "offer_code", "slug", "offer_id", "id"];

  for (const table of candidateTables) {
    for (const col of candidateCols) {
      try {
        const { data, error } = await supabase
          .from(table)
          .select("*")
          .eq(col, clean)
          .limit(1);

        if (!error && Array.isArray(data) && data.length > 0) {
          return { row: data[0], table };
        }
      } catch (_) {
        // try next column/table
      }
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

export default async function handler(req, res) {
  try {
    const q = req.query || {};
    const u = String(q.u || q.user || q.user_code || q.partner || q.creator || "").trim();
    const o = String(q.o || q.offer || q.offer_code || q.offer_id || "").trim();
    const sub1 = String(q.sub1 || "").trim();
    const sub2 = String(q.sub2 || "").trim();

    if (!u || !o) {
      return res.status(400).json({
        success: false,
        error: "Missing u (user code) or o (offer code)",
        received: { u, o }
      });
    }

    const userMatch = await findUserFlexible(u);
    const offerMatch = await findOfferFlexible(o);

    if (!userMatch || !offerMatch) {
      return res.status(400).json({
        success: false,
        error: "Invalid User Code or Offer Code",
        debug: {
          u_received: u,
          o_received: o,
          user_found: Boolean(userMatch),
          offer_found: Boolean(offerMatch)
        }
      });
    }

    const offerRow = offerMatch.row;
    const userRow = userMatch.row;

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
        error: "Offer target URL is missing in database"
      });
    }

    const clickId = "CLK_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8).toUpperCase();
    const finalUrl = buildRedirectUrl(rawOfferUrl, clickId, sub1, sub2);

    const resolvedUserCode = pickFirst(userRow, ["code", "user_code", "partner_code", "username"]) || u;
    const resolvedOfferCode = pickFirst(offerRow, ["code", "offer_code", "slug"]) || o;
    const payoutVal = Number(
      pickFirst(offerRow, ["payout", "user_payout", "creator_payout", "amount"]) || 0
    );

    // Best-effort click log in clicks table if available
    try {
      await supabase.from("clicks").insert([
        {
          click_id: clickId,
          user_code: resolvedUserCode,
          offer_code: resolvedOfferCode,
          sub1: sub1 || null,
          sub2: sub2 || null,
          payout: payoutVal
        }
      ]);
    } catch (_) {
      // Ignore if clicks table columns differ
    }

    return res.redirect(302, finalUrl);
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: "Server error in /api/go",
      details: err.message
    });
  }
}
