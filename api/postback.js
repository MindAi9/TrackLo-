module.exports = async (req, res) => {
  if (!["GET", "POST"].includes(req.method)) {
    return res.status(405).json({
      success: false,
      error: "Method not allowed"
    });
  }

  try {
    const body =
      req.method === "POST" && req.body
        ? typeof req.body === "object"
          ? req.body
          : Object.fromEntries(
              new URLSearchParams(String(req.body))
            )
        : {};

    const getValue = (key) => req.query?.[key] ?? body[key] ?? "";

    const clickId = String(
      getValue("click_id") || getValue("aff_click_id")
    ).trim();

    const secret = String(getValue("secret")).trim();

    const baseUrl = (process.env.SUPABASE_URL || "")
      .trim()
      .replace(/\/+$/, "");

    const serviceKey =
      (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

    const expectedSecret =
      (process.env.POSTBACK_SECRET || "").trim();

    if (!baseUrl || !serviceKey || !expectedSecret) {
      throw new Error("Server environment is incomplete");
    }

    if (!secret || secret !== expectedSecret) {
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

    // 1. Find original click.
    const clickQuery = new URLSearchParams({
      select: "id,click_id,offer_id,creator_id,assignment_id,partner_code,offer_code",
      click_id: `eq.${clickId}`,
      limit: "1"
    });

    const clicks = await db(`clicks?${clickQuery}`);
    const click = clicks?.[0];

    if (!click) {
      return res.status(404).json({
        success: false,
        error: "Click not found"
      });
    }

    // 2. Avoid recording the same conversion twice.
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

    if (!click.assignment_id) {
      return res.status(403).json({
        success: false,
        error: "Click has no assignment ID"
      });
    }

    // 3. Verify the assignment.
    const assignmentQuery = new URLSearchParams({
      select: "id,offer_id,creator_id,network_payout,creator_payout,status",
      id: `eq.${click.assignment_id}`,
      limit: "1"
    });

    const assignments = await db(`assignments?${assignmentQuery}`);
    const assignment = assignments?.[0];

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

    const creatorPayout = Number(assignment.creator_payout);

    if (!Number.isFinite(creatorPayout) || creatorPayout < 0) {
      return res.status(400).json({
        success: false,
        error: "Invalid creator payout"
      });
    }

    // 4. Insert using only columns in your conversions schema.
    const payload = {
      click_id: click.click_id,
      offer_id: click.offer_id,
      creator_id: click.creator_id,
      payout: creatorPayout,
      status: "pending",
      partner_code: click.partner_code || null,
      offer_code: click.offer_code || null
    };

    const result = await db("conversions?select=id,click_id,status,payout", {
      method: "POST",
      headers: {
        Prefer: "return=representation"
      },
      body: JSON.stringify(payload)
    });

    return res.status(200).json({
      success: true,
      duplicate: false,
      message: "Conversion recorded for review",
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
