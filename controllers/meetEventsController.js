import {
  decodePubSubPushBody,
  handleMeetWorkspaceEvent,
  isMeetEventsConfigured,
} from "../services/googleMeet/events.js";

/**
 * Pub/Sub push endpoint (ChatGPT Phase 2).
 * Configure topic push → POST /api/google/meet-events
 * No auth UI — optional shared token via GOOGLE_PUBSUB_PUSH_TOKEN
 */
export async function receiveMeetPubSubPush(req, res) {
  try {
    const expected = String(process.env.GOOGLE_PUBSUB_PUSH_TOKEN || "").trim();
    if (expected) {
      const got =
        req.get("x-progz-pubsub-token") ||
        req.query.token ||
        "";
      if (got !== expected) {
        return res.status(401).json({ message: "Unauthorized push" });
      }
    }

    if (!isMeetEventsConfigured() && !process.env.GOOGLE_MEET_EVENTS_ACCEPT_WITHOUT_TOPIC) {
      // Still ack so Pub/Sub doesn't retry forever when partially configured
      return res.status(204).send();
    }

    const event = decodePubSubPushBody(req.body);
    const result = await handleMeetWorkspaceEvent(event || {});
    // Pub/Sub expects 2xx to ack
    return res.status(200).json({ ok: true, result });
  } catch (error) {
    console.error("meet-events push failed:", error.message || error);
    // 5xx → Pub/Sub retry
    return res.status(500).json({ message: error.message || "event_handler_failed" });
  }
}

export async function meetEventsHealth(_req, res) {
  res.json({
    configured: isMeetEventsConfigured(),
    topic: process.env.GOOGLE_PUBSUB_TOPIC || null,
  });
}
