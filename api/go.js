
const crypto = require("crypto");

const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const SUPABASE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

function safeJson(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

const headers = {
  apikey: SUPABASE_KEY,
  Authorization: `Bearer ${SUPABASE_KEY}`,
  "Content-Type": "application/json",
  Accept: "application/json"
};

async function getRows(path) {
  const response = await fetch(
    `${SUPABASE_URL}/rest/v1/${path}`,
    { headers }
  );

  const data = safeJson(await response.text());

  if (!response.ok) {
    throw new Error(data?.message || `Database error ${response.status}`);
  }

  return Array.isArray(data) ? data : [];
}

function getValue(row, keys) {
  for (const key of keys) {
    if (row?.[key] !== null &&
        row?.[key] !== undefined &&
        String(row[key]).trim()) {
      return String(row[key]).trim();
    }
  }
  return "";
}

function attachClickId(rawUrl, clickId, sub1) {
  const value = String(rawUrl || "").trim();
  const url = new URL(
    /^https?:\/\//i.test(value) ? value : `https://${value}`
  );

  url.searchParams.set(
    url.searchParams.has("click_id") ? "click_id" : "aff_click_id",
    clickId
  );

  if (sub1 && !url.searchParams.has("sub1")) {
    url.searchParams.set("sub1", sub1);
  }

  return url.toString();
}

module.exports = async (req, res) => {
  try {
    if (req.method !== "GET") {
      return res.status(405).json({
        success: false,
        error: "Method not allowed"
      });
    }

    if (!SUPABASE_URL || !SUPABASE_KEY) {
      return res.status(500).json({
        success: false,
        error: "Missing Supabase environment"
      });
    }

    const q = req.query || {};

    const slug = String(q.slug || q.sub1 || "").trim();
    let partnerCode = String(
      q.partner_code || q.u || q.user_code || ""
    ).trim();

    let offerCode = String(
      q.offer_code || q.o || q.offer || ""
    ).trim();

    const isPreview =
      String(q.preview || "") === "1" ||
      /bot|crawler|spider|slurp|facebookexternalhit|whatsapp|telegrambot|discordbot|linkedinbot|headless/i
        .test(String(req.headers["user-agent"] || ""));

    let shortlink = null;

    if (slug) {
      const rows = await getRows(
        `shortlinks?select=id,slug,partner_code,offer_code,is_active&slug=eq.${encodeURIComponent(slug)}&limit=1`
      );

      shortlink = rows[0];

      if (!shortlink) {
        return res.status(404).json({
          success: false,
          error: "Shortlink not found"
        });
      }

      if (!shortlink.is_active) {
        return res.status(410).json({
          success: false,
          error: "Shortlink inactive"
        });
      }

      partnerCode = partnerCode || shortlink.partner_code;
      offerCode = offerCode || shortlink.offer_code;
    }

    if (!partnerCode || !offerCode) {
      return res.status(400).json({
        success: false,
        error: "Partner code and offer code required"
      });
    }

    let offers = await getRows(
      `offers?select=*&offer_code=eq.${encodeURIComponent(offerCode)}&limit=1`
    );

    if (!offers.length) {
      offers = await getRows(
        `offers?select=*&code=eq.${encodeURIComponent(offerCode)}&limit=1`
      );
    }

    const offer = offers[0];

    if (!offer) {
      return res.status(404).json({
        success: false,
        error: "Offer not found"
      });
    }

    if (
      offer.is_paused === true ||
      ["paused", "inactive", "disabled", "draft"].includes(
        String(offer.status || "").toLowerCase()
      )
    ) {
      return res.status(410).json({
        success: false,
        error: "Offer inactive"
      });
    }

    const targetUrl = getValue(offer, [
      "tracking_url",
      "offer_url",
      "url",
      "target_url",
      "destination_url",
      "link"
    ]);

    if (!targetUrl) {
      return res.status(404).json({
        success: false,
        error: "Tracking URL missing"
      });
    }

    const profiles = await getRows(
      `profiles?select=id,partner_code,status,is_suspended&partner_code=eq.${encodeURIComponent(partnerCode)}&limit=1`
    );

    const profile = profiles[0];

    if (!profile) {
      return res.status(404).json({
        success: false,
        error: "Creator not found"
      });
    }

    if (
      profile.is_suspended === true ||
      String(profile.status || "").toLowerCase() === "suspended"
    ) {
      return res.status(403).json({
        success: false,
        error: "Creator suspended"
      });
    }

    const approvals = await getRows(
      `offer_approvals?select=id,approved,payout&offer_id=eq.${encodeURIComponent(offer.id)}&creator_id=eq.${encodeURIComponent(profile.id)}&limit=1`
    );

    if (!approvals[0] || approvals[0].approved !== true) {
      return res.status(403).json({
        success: false,
        error: "Offer not approved"
      });
    }

    const assignments = await getRows(
      `assignments?select=id,creator_payout,status&offer_id=eq.${encodeURIComponent(offer.id)}&creator_id=eq.${encodeURIComponent(profile.id)}&limit=1`
    );

    const assignment = assignments[0];

    if (
      !assignment ||
      ["paused", "inactive", "disabled", "rejected"].includes(
        String(assignment.status || "").toLowerCase()
      )
    ) {
      return res.status(403).json({
        success: false,
        error: "Active assignment not found"
      });
    }

    const clickId =
      String(q.click_id || "").trim() ||
      `CLK_${Date.now()}_${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

    if (!isPreview) {
      const ip = String(
        req.headers["x-forwarded-for"] ||
        req.socket?.remoteAddress ||
        ""
      ).split(",")[0].trim();

      const ua = String(req.headers["user-agent"] || "");

      const visitorHash = crypto
        .createHash("sha256")
        .update(`${ip}|${ua}|${offer.id}|${profile.id}`)
        .digest("hex")
        .slice(0, 32);

      const visitors = await getRows(
        `clicks?select=id&visitor_hash=eq.${encodeURIComponent(visitorHash)}&offer_id=eq.${encodeURIComponent(offer.id)}&creator_id=eq.${encodeURIComponent(profile.id)}&limit=1`
      );

      const payout = Number(
        assignment.creator_payout ?? approvals[0].payout ?? 0
      );

      const clickPayload = {
        click_id: clickId,
        offer_id: offer.id,
        creator_id: profile.id,
        assignment_id: assignment.id,
        visitor_hash: visitorHash,
        is_unique: visitors.length === 0,
        partner_code: profile.partner_code,
        offer_code: offer.offer_code || offer.code || offerCode,
        slug: slug || null,
        partner_id: profile.partner_code,
        user_code: profile.partner_code,
        payout: Number.isFinite(payout) ? payout : 0,
        shortlink_id: shortlink?.id || null
      };

      const insert = await fetch(
        `${SUPABASE_URL}/rest/v1/clicks?on_conflict=click_id`,
        {
          method: "POST",
          headers: {
            ...headers,
            Prefer: "resolution=ignore-duplicates,return=minimal"
          },
          body: JSON.stringify(clickPayload)
        }
      );

      if (!insert.ok) {
        const error = safeJson(await insert.text());
        throw new Error(error?.message || "Click save failed");
      }
    }

    const redirect = attachClickId(
      targetUrl,
      clickId,
      slug || offerCode
    );

    res.setHeader("Cache-Control", "no-store, max-age=0");
    res.writeHead(302, { Location: redirect });
    return res.end();

  } catch (error) {
    return res.status(500).json({
      success: false,
      error: "Tracking failed",
      details: error.message
    });
  }
};
