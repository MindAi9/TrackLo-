const crypto = require("crypto");

module.exports = async (req, res) => {
  if (req.method !== "GET") {
    return res.status(405).json({
      success: false,
      error: "Method not allowed"
    });
  }

  try {
    const code = String(req.query.code || "")
      .trim()
      .toUpperCase();

    const tag = String(req.query.tag || "")
      .trim()
      .slice(0, 40)
      .replace(/[^a-zA-Z0-9_-]/g, "");

    const baseUrl = (process.env.SUPABASE_URL || "")
      .trim()
      .replace(/\/+$/, "");

    const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "")
      .trim();

    if (!baseUrl || !key) {
      throw new Error("Missing server environment");
    }

    if (!code) {
      return res.status(400).json({
        success: false,
        error: "Short code is required"
      });
    }

    const headers = {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json"
    };

    async function db(path, options = {}) {
      const response = await fetch(`${baseUrl}/rest/v1/${path}`, {
        ...options,
        headers: {
          ...headers,
          ...(options.headers || {})
        }
      });

      const body = await response.text();

      let data;
      try {
        data = body ? JSON.parse(body) : null;
      } catch {
        data = { message: body };
      }

      if (!response.ok) {
        throw new Error(
          data?.message || `Database error ${response.status}`
        );
      }

      return data;
    }

    // 1. Find assignment by short code
    const aq = new URLSearchParams({
      select: "id,offer_id,creator_id,status,short_code",
      short_code: `eq.${code}`,
      limit: "1"
    });

    const assignments = await db(`assignments?${aq}`);

    if (!assignments || !assignments.length) {
      return res.status(404).json({
        success: false,
        error: "Assignment not found"
      });
    }

    const assignment = assignments[0];

    if (
      assignment.status &&
      String(assignment.status).toLowerCase() !== "active"
    ) {
      return res.status(403).json({
        success: false,
        error: "Assignment is not active"
      });
    }

    // 2. Verify offer
    const oq = new URLSearchParams({
      select: "id,offer_url,status,is_paused",
      id: `eq.${assignment.offer_id}`,
      limit: "1"
    });

    const offers = await db(`offers?${oq}`);
    const offer = offers?.[0];

    if (!offer) {
      return res.status(404).json({
        success: false,
        error: "Offer not found"
      });
    }

    const offerStatus = String(offer.status || "").toLowerCase();
    if (
      offerStatus === "archived" ||
      offerStatus === "deleted" ||
      offerStatus === "inactive" ||
      offerStatus === "paused" ||
      offer.is_paused === true
    ) {
      return res.status(403).json({
        success: false,
        error: "Offer is inactive or paused"
      });
    }

    if (!offer.offer_url) {
      throw new Error("Offer URL is missing");
    }

    // 3. Generate click ID & visitor hash first so {click_id} can be replaced cleanly
    const clickId = "CLK_" + crypto.randomBytes(16).toString("hex");
    const visitorHash = "v_" + crypto.randomBytes(12).toString("hex");

    let rawDest = String(offer.offer_url).trim();
    if (rawDest.includes("{click_id}")) {
      rawDest = rawDest.replace(/\{click_id\}/g, clickId);
    }

    const destination = new URL(rawDest);

    if (
      destination.protocol !== "https:" ||
      destination.hostname !== "aff.taskzone.xyz"
    ) {
      throw new Error("Offer URL is not the approved TaskZone URL");
    }

    if (!destination.searchParams.has("aff_click_id")) {
      throw new Error("Offer URL must contain aff_click_id");
    }

    destination.searchParams.set("aff_click_id", clickId);

    if (tag) {
      destination.searchParams.set("sub1", tag);
    }

    // 4. Save real click in Supabase
    const click = {
      click_id: clickId,
      offer_id: assignment.offer_id,
      creator_id: assignment.creator_id,
      assignment_id: assignment.id,
      visitor_hash: visitorHash,
      is_unique: true,
      custom_tag: tag || null
    };

    await db("clicks", {
      method: "POST",
      headers: {
        Prefer: "return=minimal"
      },
      body: JSON.stringify(click)
    });

    // 5. Redirect only after successful database insert
    return res.redirect(302, destination.toString());
  } catch (error) {
    console.error("TrackLo Go Error:", error.message);

    return res.status(500).json({
      success: false,
      error: "Click tracking failed",
      details: error.message
    });
  }
};
