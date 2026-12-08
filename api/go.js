
const crypto = require("crypto");

module.exports = async (req, res) => {
  if (req.method !== "GET") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  try {
    const uCode = String(req.query.u || "").trim();
    const oCode = String(req.query.o || "").trim();
    const tag = String(req.query.tag || "")
      .trim()
      .slice(0, 40)
      .replace(/[^a-zA-Z0-9_-]/g, "");

    if (!uCode || !/^[a-zA-Z0-9_-]+$/.test(uCode) || !/^\d+$/.test(oCode)) {
      return res.status(400).json({
        success: false,
        error: "Invalid User Code or Offer Code"
      });
    }

    const baseUrl = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
    const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

    if (!baseUrl || !key) throw new Error("Missing Supabase environment");

    const headers = {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json"
    };

    async function db(path, options = {}) {
      const r = await fetch(`${baseUrl}/rest/v1/${path}`, {
        ...options,
        headers: { ...headers, ...(options.headers || {}) }
      });

      const text = await r.text();
      const data = text ? JSON.parse(text) : null;

      if (!r.ok) throw new Error(data?.message || `Database error ${r.status}`);
      return data;
    }

    // Find exact active creator
    const creatorQuery = new URLSearchParams({
      select: "id",
      partner_code: `eq.${uCode}`,
      role: "eq.creator",
      status: "eq.active",
      is_suspended: "eq.false",
      limit: "1"
    });

    const creators = await db(`profiles?${creatorQuery}`);
    const creator = creators?.[0];

    if (!creator) {
      return res.status(404).json({
        success: false,
        error: "Creator not found or inactive"
      });
    }

    // Find exact active offer
    const offerQuery = new URLSearchParams({
      select: "id,offer_url",
      offer_code: `eq.${oCode}`,
      status: "eq.active",
      is_paused: "eq.false",
      limit: "1"
    });

    const offers = await db(`offers?${offerQuery}`);
    const offer = offers?.[0];

    if (!offer || !offer.offer_url) {
      return res.status(404).json({
        success: false,
        error: "Offer not found, inactive, or URL missing"
      });
    }

    // Verify active assignment
    const assignmentQuery = new URLSearchParams({
      select: "id",
      creator_id: `eq.${creator.id}`,
      offer_id: `eq.${offer.id}`,
      status: "eq.active",
      limit: "1"
    });

    const assignments = await db(`assignments?${assignmentQuery}`);
    const assignment = assignments?.[0];

    if (!assignment) {
      return res.status(403).json({
        success: false,
        error: "No active assignment for this creator and offer"
      });
    }

    const clickId = "CLK_" + crypto.randomBytes(16).toString("hex");

    const destination = new URL(String(offer.offer_url).trim());

    if (destination.protocol !== "https:") {
      throw new Error("Offer URL must use HTTPS");
    }

    destination.searchParams.set("aff_click_id", clickId);
    if (tag) destination.searchParams.set("sub1", tag);

    const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    const userAgent = String(req.headers["user-agent"] || "");

    const visitorHash = "v_" + crypto
      .createHash("sha256")
      .update(`${ip}|${userAgent}|${assignment.id}`)
      .digest("hex")
      .slice(0, 32);

    const previous = await db(
      `clicks?assignment_id=eq.${encodeURIComponent(assignment.id)}&visitor_hash=eq.${encodeURIComponent(visitorHash)}&limit=1&select=id`
    );

    await db("clicks", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        click_id: clickId,
        offer_id: offer.id,
        creator_id: creator.id,
        assignment_id: assignment.id,
        visitor_hash: visitorHash,
        is_unique: !previous?.length,
        custom_tag: tag || null
      })
    });

    return res.redirect(302, destination.toString());

  } catch (error) {
    console.error("TrackLo go.js error:", error);
    return res.status(500).json({
      success: false,
      error: "Tracking server error",
      details: error.message
    });
  }
};
