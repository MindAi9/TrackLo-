
module.exports = async (req, res) => {
  if (req.method !== "GET") {
    return res.status(405).json({
      success: false,
      error: "Method not allowed"
    });
  }

  try {
    // 1. Read query parameters
    const clickId =
      typeof req.query.click_id === "string"
        ? req.query.click_id.trim()
        : "";

    const secret =
      typeof req.query.secret === "string"
        ? req.query.secret.trim()
        : "";

    // 2. Read environment variables
    const supabaseUrl = (process.env.SUPABASE_URL || "").trim();
    const serviceKey =
      (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
    const postbackSecret =
      (process.env.POSTBACK_SECRET || "").trim();

    if (!supabaseUrl || !serviceKey || !postbackSecret) {
      console.error("Missing server environment variable");

      return res.status(500).json({
        success: false,
        error: "Server environment is incomplete"
      });
    }

    // 3. Verify secret
    if (!secret || secret !== postbackSecret) {
      console.log("Postback authentication failed", {
        secretReceived: !!secret,
        receivedLength: secret.length,
        configuredLength: postbackSecret.length
      });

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

    // 4. Validate Supabase URL
    const baseUrl = supabaseUrl.replace(/\/+$/, "");

    if (!/^https:\/\/.+/i.test(baseUrl)) {
      throw new Error("Invalid SUPABASE_URL");
    }

    const headers = {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json"
    };

    // Helper: safely read Supabase responses
    async function readResponse(response) {
      const text = await response.text();

      let data;

      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = { message: text || "Invalid response from Supabase" };
      }

      if (!response.ok) {
        const message =
          data?.message ||
          data?.error_description ||
          data?.details ||
          data?.hint ||
          `Supabase returned HTTP ${response.status}`;

        throw new Error(message);
      }

      return data;
    }

    // 5. Verify click
    const clickUrl = new URL(`${baseUrl}/rest/v1/clicks`);

    clickUrl.searchParams.set(
      "select",
      "id,click_id,offer_id,creator_id,assignment_id"
    );

    clickUrl.searchParams.set("click_id", `eq.${clickId}`);
    clickUrl.searchParams.set("limit", "1");

    const clickResponse = await fetch(clickUrl, { headers });
    const clicks = await readResponse(clickResponse);

    if (!Array.isArray(clicks) || clicks.length === 0) {
      return res.status(404).json({
        success: false,
        error: "Click not found"
      });
    }

    const click = clicks[0];

    if (!click.assignment_id) {
      return res.status(400).json({
        success: false,
        error: "Click has no verified assignment"
      });
    }

    // 6. Verify assignment
    const assignmentUrl = new URL(
      `${baseUrl}/rest/v1/assignments`
    );

    assignmentUrl.searchParams.set(
      "select",
      "id,offer_id,creator_id,network_payout,status"
    );

    assignmentUrl.searchParams.set(
      "id",
      `eq.${click.assignment_id}`
    );

    assignmentUrl.searchParams.set("limit", "1");

    const assignmentResponse = await fetch(
      assignmentUrl,
      { headers }
    );

    const assignments = await readResponse(assignmentResponse);

    if (!Array.isArray(assignments) || assignments.length === 0) {
      return res.status(404).json({
        success: false,
        error: "Assignment not found"
      });
    }

    const assignment = assignments[0];

    if (
      String(assignment.creator_id) !== String(click.creator_id) ||
      String(assignment.offer_id) !== String(click.offer_id) ||
      assignment.status !== "active"
    ) {
      return res.status(403).json({
        success: false,
        error: "Click and assignment do not match"
      });
    }

    // 7. Validate payout
    const payout = Number(assignment.network_payout);

    if (!Number.isFinite(payout) || payout < 0) {
      return res.status(400).json({
        success: false,
        error: "Invalid assignment payout"
      });
    }

    // 8. Insert conversion
    const insertResponse = await fetch(
      `${baseUrl}/rest/v1/conversions`,
      {
        method: "POST",
        headers: {
          ...headers,
          Prefer: "return=representation"
        },
        body: JSON.stringify({
          click_id: click.click_id,
          user_id: assignment.creator_id,
          creator_id: assignment.creator_id,
          offer_id: assignment.offer_id,
          payout,
          status: "pending"
        })
      }
    );

    const result = await readResponse(insertResponse);

    if (!Array.isArray(result) || !result.length) {
      throw new Error("Conversion insert returned no record");
    }

    return res.status(200).json({
      success: true,
      message: "Conversion recorded for review",
      conversion: result[0]
    });

  } catch (error) {
    console.error("Postback processing error:", error.message);

    return res.status(500).json({
      success: false,
      error: "Postback processing failed",
      details: error.message
    });
  }
};
