
module.exports = async (req, res) => {
  if (!["GET", "POST"].includes(req.method)) {
    return res.status(405).json({
      success: false,
      error: "Method not allowed"
    });
  }

  try {
    const body = req.method === "POST" && req.body
      ? (typeof req.body === "object"
          ? req.body
          : Object.fromEntries(new URLSearchParams(String(req.body))))
      : {};

    const getValue = (key) => req.query?.[key] ?? body[key] ?? "";

    const clickId = String(
      getValue("click_id") || getValue("aff_click_id")
    ).trim();

    const secret = String(getValue("secret")).trim();

    const baseUrl = (process.env.SUPABASE_URL || "")
      .trim()
      .replace(/\/+$/, "");

    const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
    const postbackSecret = (process.env.POSTBACK_SECRET || "").trim();

    if (!baseUrl || !serviceKey || !postbackSecret) {
      throw new Error("Server environment is incomplete");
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
        error: "click_id or aff_click_id is required"
      });
    }

    const headers = {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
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

      const text = await response.text();
      let data = null;

      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = { message: text };
      }

      if (!response.ok) {
        const error = new Error(
          data?.message || `Supabase error ${response.status}`
        );
        error.code = data?.code;
        throw error;
      }

      return data;
    }

    // Find the exact click
    const clickQuery = new URLSearchParams({
      select: "id,click_id,offer_id,creator_id,assignment_id",
      click_id: `eq.${clickId}`,
      limit: "1"
    });

    const clicks = await db(`clicks?${clickQuery}`);

    if (!clicks?.length) {
      return res.status(404).json({
        success: false,
        error: "Click not found"
      });
    }

    const click = clicks[0];

    // Stop duplicate conversions
    const existingQuery = new URLSearchParams({
      select: "id,click_id,status,payout",
      click_id: `eq.${click.click_id}`,
      limit: "1"
    });

    const existing = await db(`conversions?${existingQuery}`);

    if (existing?.length) {
      return res.status(200).json({
        success: true,
        duplicate: true,
        message: "Conversion already recorded",
        conversion: existing[0]
      });
    }

    // Find the matching active assignment
    let assignment = null;

    if (click.assignment_id) {
      const assignmentQuery = new URLSearchParams({
        select: "id,offer_id,creator_id,network_payout,creator_payout,status",
        id: `eq.${click.assignment_id}`,
        limit: "1"
      });

      const rows = await db(`assignments?${assignmentQuery}`);
      assignment = rows?.[0] || null;
    } else {
      const assignmentQuery = new URLSearchParams({
        select: "id,offer_id,creator_id,network_payout,creator_payout,status",
        offer_id: `eq.${click.offer_id}`,
        creator_id: `eq.${click.creator_id}`,
        status: "eq.active",
        limit: "1"
      });

      const rows = await db(`assignments?${assignmentQuery}`);
      assignment = rows?.[0] || null;
    }

    if (
      !assignment ||
      String(assignment.offer_id) !== String(click.offer_id) ||
      String(assignment.creator_id) !== String(click.creator_id) ||
      String(assignment.status).toLowerCase() !== "active"
    ) {
      return res.status(403).json({
        success: false,
        error: "No matching active assignment"
      });
    }

    const networkRevenue = Number(assignment.network_payout);

    if (!Number.isFinite(networkRevenue) || networkRevenue <= 0) {
      return res.status(400).json({
        success: false,
        error: "Valid network payout is not set"
      });
    }

    const creatorEarnings = Number(assignment.creator_payout || 0);
    const platformProfit = Number(
      (networkRevenue - creatorEarnings).toFixed(2)
    );

    const rawParams = {
      sub_aff_id: String(getValue("sub_aff_id") || ""),
      offerid: String(getValue("offerid") || ""),
      event_name: String(getValue("event_name") || ""),
      ip: String(getValue("ip") || "")
    };

    // Save conversion using only columns in the confirmed schema
    const result = await db("conversions", {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        click_id: click.click_id,
        offer_id: click.offer_id,
        creator_id: click.creator_id,
        assignment_id: assignment.id,
        payout: networkRevenue,
        status: "pending",
        raw_params: rawParams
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
      conversion: result?.[0] || null
    });

  } catch (error) {
    if (
      error.code === "23505" ||
      /duplicate key|unique constraint/i.test(error.message || "")
    ) {
      return res.status(200).json({
        success: true,
        duplicate: true,
        message: "Conversion already recorded"
      });
    }

    console.error("TrackLo postback error:", error.message);

    return res.status(500).json({
      success: false,
      error: "Postback processing failed",
      details: error.message
    });
  }
};
