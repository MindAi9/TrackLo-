module.exports = async (req, res) => {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const { click_id, secret } = req.query;

    const supabaseUrl = process.env.SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const postbackSecret = process.env.POSTBACK_SECRET;

    if (!supabaseUrl || !serviceKey || !postbackSecret) {
      return res.status(500).json({
        error: "Server environment is incomplete"
      });
    }

    const cleanSecret = typeof secret === "string" ? secret.trim() : "";
    const cleanEnvSecret = postbackSecret.trim();

    if (!cleanSecret || cleanSecret !== cleanEnvSecret) {
      return res.status(401).json({
        error: "Invalid postback secret"
      });
    }

    if (!click_id) {
      return res.status(400).json({
        error: "click_id is required"
      });
    }

    const baseUrl = supabaseUrl.trim().replace(/\/$/, "");
    const cleanServiceKey = serviceKey.trim();

    const headers = {
      apikey: cleanServiceKey,
      Authorization: `Bearer ${cleanServiceKey}`,
      "Content-Type": "application/json"
    };

    // 1. Verify that the click exists
    const clickUrl = new URL(`${baseUrl}/rest/v1/clicks`);
    clickUrl.searchParams.set(
      "select",
      "id,click_id,offer_id,creator_id,assignment_id"
    );
    clickUrl.searchParams.set("click_id", `eq.${click_id}`);
    clickUrl.searchParams.set("limit", "1");

    const clickResponse = await fetch(clickUrl, { headers });
    const clicks = await clickResponse.json();

    if (!clickResponse.ok) {
      throw new Error(
        clicks.message || clicks.error_description || "Could not verify click"
      );
    }

    if (!clicks.length) {
      return res.status(404).json({
        error: "Click not found"
      });
    }

    const click = clicks[0];

    if (!click.assignment_id) {
      return res.status(400).json({
        error: "Click has no verified assignment"
      });
    }

    // 2. Verify the assignment
    const assignmentUrl = new URL(`${baseUrl}/rest/v1/assignments`);
    assignmentUrl.searchParams.set(
      "select",
      "id,offer_id,creator_id,network_payout,status"
    );
    assignmentUrl.searchParams.set("id", `eq.${click.assignment_id}`);
    assignmentUrl.searchParams.set("limit", "1");

    const assignmentResponse = await fetch(assignmentUrl, { headers });
    const assignments = await assignmentResponse.json();

    if (!assignmentResponse.ok) {
      throw new Error(
        assignments.message || assignments.error_description || "Could not verify assignment"
      );
    }

    if (!assignments.length) {
      return res.status(404).json({
        error: "Assignment not found"
      });
    }

    const assignment = assignments[0];

    if (
      assignment.creator_id !== click.creator_id ||
      assignment.offer_id !== click.offer_id ||
      assignment.status !== "active"
    ) {
      return res.status(403).json({
        error: "Click and assignment do not match"
      });
    }

    // 3. Record a pending conversion
    const insertResponse = await fetch(`${baseUrl}/rest/v1/conversions`, {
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
        payout: assignment.network_payout,
        status: "pending"
      })
    });

    const result = await insertResponse.json();

    if (insertResponse.status === 409 || result.code === "23505") {
      return res.status(409).json({
        error: "Conversion already recorded"
      });
    }

    if (!insertResponse.ok) {
      throw new Error(result.message || "Conversion insert failed");
    }

    return res.status(200).json({
      success: true,
      message: "Conversion recorded for review",
      conversion: result[0]
    });
  } catch (error) {
    console.error("Postback error:", error.message);

    return res.status(500).json({
      error: "Postback processing failed",
      details: error.message
    });
  }
};
