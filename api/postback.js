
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
        throw new Error(
          data?.message || data?.details ||
          `Supabase HTTP ${response.status}`
        );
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

    // Find assignment using assignment_id first
    let assignment = null;

    if (click.assignment_id) {
      const q = new URLSearchParams({
        select: "id,offer_id,creator_id,network_payout,status",
        id: `eq.${click.assignment_id}`,
        limit: "1"
      });

      const rows = await request(`assignments?${q}`);
      assignment = rows?.[0] || null;
    }

    // If assignment_id is NULL, find matching active assignment
    if (!assignment) {
      const q = new URLSearchParams({
        select: "id,offer_id,creator_id,network_payout,status",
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
      assignment.status !== "active"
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

    const payout = Number(assignment.network_payout);

    if (!Number.isFinite(payout) || payout <= 0) {
      return res.status(400).json({
        success: false,
        error: "Assignment network_payout must be set to the real payout before recording a conversion"
      });
    }

    // Insert conversion
    const result = await request("conversions", {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        click_id: click.click_id,
        user_id: assignment.creator_id,
        creator_id: assignment.creator_id,
        offer_id: assignment.offer_id,
        payout,
        status: "pending"
      })
    });

    return res.status(200).json({
      success: true,
      message: "Conversion recorded for review",
      conversion: result?.[0] || null
    });

  } catch (error) {
    console.error("Postback error:", error.message);

    return res.status(500).json({
      success: false,
      error: "Postback processing failed",
      details: error.message
    });
  }
};
