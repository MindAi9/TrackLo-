module.exports = async (req, res) => {
  if (req.method !== "GET") {
    return res.status(405).json({
      success: false,
      error: "Method not allowed"
    });
  }

  try {
    const clickId = String(req.query.click_id || "").trim();
    const secret = String(req.query.secret || "").trim();

    const subAffId = String(req.query.sub_aff_id || "").trim() || null;
    const externalOfferId = String(req.query.offerid || "").trim() || null;
    const eventName = String(req.query.event_name || "").trim() || null;
    const callbackIp = String(req.query.ip || "").trim() || null;

    const baseUrl = (process.env.SUPABASE_URL || "")
      .trim()
      .replace(/\/+$/, "");

    const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
    const postbackSecret = (process.env.POSTBACK_SECRET || "").trim();

    if (!baseUrl || !serviceKey || !postbackSecret) {
      return res.status(500).json({
        success: false,
        error: "Server environment is incomplete"
      });
    }

    if (!secret || secret !== postbackSecret) {
      return res.status(401).json({
        success: false,
        error: "Invalid postback secret"
      });
    }

    if (!clickId) {
      return res.status(400).json({
        success: false,
        error: "click_id is required"
      });
    }

    const headers = {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json"
    };

    async function request(path, options = {}) {
      const response = await fetch(`${baseUrl}/rest/v1/${path}`, {
        ...options,
        headers: {
          ...headers,
          ...(options.headers || {})
        }
      });

      const text = await response.text();
      let data = null;

      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = { message: text };
      }

      if (!response.ok) {
        const err = new Error(
          data?.message || data?.details ||
          `Supabase HTTP ${response.status}`
        );
        err.code = data?.code || null;
        err.status = response.status;
        throw err;
      }

      return data;
    }

    // Find click
    const clickQuery = new URLSearchParams({
      select: "id,click_id,offer_id,creator_id,assignment_id",
      click_id: `eq.${clickId}`,
      limit: "1"
    });

    const clicks = await request(`clicks?${clickQuery}`);

    if (!clicks?.length) {
      return res.status(404).json({
        success: false,
        error: "Click not found"
      });
    }

    const click = clicks[0];

    // Prevent duplicate conversion for the same click_id
    const existingQuery = new URLSearchParams({
      select: "id,click_id,offer_id,creator_id,payout,status,created_at",
      click_id: `eq.${click.click_id}`,
      limit: "1"
    });

    const existingConversions = await request(`conversions?${existingQuery}`);

    if (existingConversions?.length) {
      return res.status(200).json({
        success: true,
        duplicate: true,
        message: "Conversion already recorded for this click_id",
        conversion: existingConversions[0]
      });
    }

    // Find assignment using assignment_id first
    let assignment = null;

    if (click.assignment_id) {
      const q = new URLSearchParams({
        select: "id,offer_id,creator_id,publisher_id,network_payout,creator_payout,status",
        id: `eq.${click.assignment_id}`,
        limit: "1"
      });

      const rows = await request(`assignments?${q}`);
      assignment = rows?.[0] || null;
    }

    // If assignment_id is NULL, find matching active assignment
    if (!assignment) {
      const q = new URLSearchParams({
        select: "id,offer_id,creator_id,publisher_id,network_payout,creator_payout,status",
        offer_id: `eq.${click.offer_id}`,
        creator_id: `eq.${click.creator_id}`,
        status: "eq.active",
        order: "created_at.desc",
        limit: "1"
      });

      const rows = await request(`assignments?${q}`);
      assignment = rows?.[0] || null;
    }

    if (!assignment) {
      return res.status(400).json({
        success: false,
        error: "No active assignment found for this creator and offer. Assign this offer first."
      });
    }

    if (
      String(assignment.offer_id) !== String(click.offer_id) ||
      String(assignment.creator_id) !== String(click.creator_id) ||
      String(assignment.status || "").toLowerCase() !== "active"
    ) {
      return res.status(403).json({
        success: false,
        error: "Click and assignment do not match"
      });
    }

    // Link the existing click to the verified assignment
    if (!click.assignment_id) {
      const q = new URLSearchParams({
        id: `eq.${click.id}`
      });

      await request(`clicks?${q}`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({
          assignment_id: assignment.id
        })
      });
    }

    const networkRevenue = Number(assignment.network_payout);

    if (!Number.isFinite(networkRevenue) || networkRevenue <= 0) {
      return res.status(400).json({
        success: false,
        error: "Assignment network_payout must be set to the real payout before recording a conversion"
      });
    }

    const rawCreatorPayout =
      assignment.creator_payout !== null && assignment.creator_payout !== undefined
        ? Number(assignment.creator_payout)
        : 0;

    const creatorEarnings =
      Number.isFinite(rawCreatorPayout) && rawCreatorPayout >= 0
        ? rawCreatorPayout
        : 0;

    const platformProfit = Number((networkRevenue - creatorEarnings).toFixed(2));

    // Insert conversion as pending (never count pending as confirmed earnings)
    const result = await request("conversions", {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        click_id: click.click_id,
        user_id: assignment.creator_id,
        creator_id: assignment.creator_id,
        offer_id: assignment.offer_id,
        payout: networkRevenue,
        status: "pending"
      })
    });

    return res.status(200).json({
      success: true,
      duplicate: false,
      message: "Conversion recorded for review",
      earnings_breakdown: {
        network_revenue: networkRevenue,
        creator_earnings: creatorEarnings,
        platform_profit: platformProfit,
        confirmed_earnings: 0,
        status: "pending"
      },
      meta: {
        sub_aff_id: subAffId,
        offerid: externalOfferId,
        event_name: eventName,
        ip: callbackIp
      },
      conversion: result?.[0] || null
    });

  } catch (error) {
    if (
      error.code === "23505" ||
      /duplicate key value|unique constraint/i.test(error.message || "")
    ) {
      return res.status(200).json({
        success: true,
        duplicate: true,
        message: "Conversion already recorded for this click_id"
      });
    }

    console.error("Postback error:", error.message);

    return res.status(500).json({
      success: false,
      error: "Postback processing failed",
      details: error.message
    });
  }
};
