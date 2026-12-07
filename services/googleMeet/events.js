/**
 * Google Workspace Events + Pub/Sub integration (ChatGPT Phase 2).
 * Creates per-space subscriptions; push webhook triggers REST reconcile.
 */
import MeetSubscription from "../../models/MeetSubscription.js";
import Batch from "../../models/Batch.js";
import ClassSession from "../../models/ClassSession.js";
import { isGoogleMeetConfigured } from "./client.js";
import { reconcileClassSession } from "./reconcile.js";

const EVENTS_BASE = "https://workspaceevents.googleapis.com/v1";

export const MEET_EVENT_TYPES = [
  "google.workspace.meet.conference.v2.started",
  "google.workspace.meet.conference.v2.ended",
  "google.workspace.meet.participant.v2.joined",
  "google.workspace.meet.participant.v2.left",
  "google.workspace.meet.recording.v2.fileGenerated",
  "google.workspace.meet.transcript.v2.fileGenerated",
];

export function isMeetEventsConfigured() {
  return (
    isGoogleMeetConfigured() &&
    Boolean(String(process.env.GOOGLE_PUBSUB_TOPIC || "").trim())
  );
}

async function workspaceEventsRequest(method, path, { params, data } = {}) {
  // meetRequest uses Meet BASE — call Events API with absolute URL via axios pattern in client
  const { default: axios } = await import("axios");
  const { JWT } = await import("google-auth-library");

  const clientEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const privateKey = String(process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY || "")
    .replace(/\\n/g, "\n")
    .trim();
  const subject = process.env.GOOGLE_MEET_DELEGATED_USER;

  const jwt = new JWT({
    email: clientEmail,
    key: privateKey,
    scopes: [
      "https://www.googleapis.com/auth/meetings.space.created",
      "https://www.googleapis.com/auth/meetings.space.readonly",
      "https://www.googleapis.com/auth/drive.meet.readonly",
    ],
    subject,
  });
  const tokens = await jwt.authorize();
  const url = path.startsWith("http") ? path : `${EVENTS_BASE}/${path.replace(/^\//, "")}`;

  try {
    const res = await axios({
      method,
      url,
      params,
      data,
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        "Content-Type": "application/json",
      },
      timeout: 30000,
    });
    return res.data;
  } catch (error) {
    const message =
      error.response?.data?.error?.message ||
      error.response?.data?.message ||
      error.message;
    const err = new Error(message);
    err.status = error.response?.status;
    err.details = error.response?.data;
    throw err;
  }
}

/**
 * Create Workspace Events subscription for a Meet space → Pub/Sub topic.
 */
export async function createSpaceEventSubscription({
  meetSpaceName,
  batchId = null,
} = {}) {
  if (!isMeetEventsConfigured()) {
    return { created: false, skipped: "events_not_configured" };
  }
  if (!meetSpaceName) return { created: false, skipped: "no_space" };

  const topic = String(process.env.GOOGLE_PUBSUB_TOPIC).trim();
  const existing = await MeetSubscription.findOne({
    meetSpaceName,
    state: "active",
  }).lean();
  if (existing?.subscriptionName) {
    return { created: false, skipped: "already_subscribed", subscription: existing };
  }

  const body = {
    targetResource: `//meet.googleapis.com/${meetSpaceName}`,
    eventTypes: MEET_EVENT_TYPES,
    payloadOptions: { includeResource: false },
    notificationEndpoint: { pubsubTopic: topic },
    // 1 day TTL common for includeResource:false; renew cron extends
    ttl: process.env.GOOGLE_MEET_EVENTS_TTL || "86400s",
  };

  try {
    const sub = await workspaceEventsRequest("POST", "subscriptions", { data: body });
    const doc = await MeetSubscription.create({
      batch: batchId || null,
      meetSpaceName,
      subscriptionName: sub.name,
      eventTypes: sub.eventTypes || MEET_EVENT_TYPES,
      pubsubTopic: topic,
      expireTime: sub.expireTime ? new Date(sub.expireTime) : null,
      state: "active",
      lastRenewedAt: new Date(),
    });
    return { created: true, subscription: doc };
  } catch (error) {
    console.error("createSpaceEventSubscription failed:", error.message || error);
    return { created: false, error: error.message };
  }
}

export async function renewMeetSubscriptions({ withinHours = 12 } = {}) {
  if (!isMeetEventsConfigured()) return { renewed: 0, skipped: "not_configured" };

  const cutoff = new Date(Date.now() + withinHours * 60 * 60 * 1000);
  const due = await MeetSubscription.find({
    state: "active",
    expireTime: { $ne: null, $lte: cutoff },
  }).limit(50);

  let renewed = 0;
  for (const doc of due) {
    try {
      // PATCH subscriptions/{id} with new ttl
      const updated = await workspaceEventsRequest("PATCH", doc.subscriptionName, {
        params: { updateMask: "ttl" },
        data: { ttl: process.env.GOOGLE_MEET_EVENTS_TTL || "86400s" },
      });
      doc.expireTime = updated.expireTime ? new Date(updated.expireTime) : doc.expireTime;
      doc.lastRenewedAt = new Date();
      doc.lastError = null;
      await doc.save();
      renewed += 1;
    } catch (error) {
      doc.state = "error";
      doc.lastError = error.message;
      await doc.save();
      console.error(`Meet subscription renew failed ${doc.subscriptionName}:`, error.message);
    }
  }
  return { renewed, checked: due.length };
}

/**
 * Handle a decoded Pub/Sub / Workspace event — trigger reconcile for related session.
 */
export async function handleMeetWorkspaceEvent(eventPayload = {}) {
  const eventType =
    eventPayload.type ||
    eventPayload.eventType ||
    eventPayload?.message?.attributes?.ce_type ||
    "";

  const data = eventPayload.data || eventPayload;
  // CloudEvents often nest Meet resource names
  const spaceName =
    data?.space?.name ||
    data?.meetingSpace ||
    extractSpaceFromTarget(eventPayload.targetResource) ||
    null;

  const conferenceName =
    data?.conferenceRecord?.name ||
    data?.conferenceRecordName ||
    (typeof data?.conferenceRecord === "string" ? data.conferenceRecord : null);

  if (spaceName) {
    await MeetSubscription.updateOne(
      { meetSpaceName: spaceName },
      { $set: { lastEventAt: new Date() } }
    );
  }

  // Find open or latest ended session for this space's batch
  let batch = null;
  if (spaceName) {
    batch = await Batch.findOne({ meetSpaceName: spaceName }).select("_id").lean();
  }

  let sessionId = null;
  if (batch) {
    const open = await ClassSession.findOne({ batch: batch._id, endTime: null })
      .sort({ startTime: -1 })
      .select("_id")
      .lean();
    if (open) sessionId = open._id;
    else {
      const recent = await ClassSession.findOne({ batch: batch._id, endTime: { $ne: null } })
        .sort({ endTime: -1 })
        .select("_id")
        .lean();
      sessionId = recent?._id || null;
    }
  }

  const shouldReconcile =
    /conference\.v2\.ended/i.test(eventType) ||
    /recording\.v2\.fileGenerated/i.test(eventType) ||
    /participant\.v2\.(joined|left)/i.test(eventType) ||
    /conference\.v2\.started/i.test(eventType);

  let reconcile = null;
  if (shouldReconcile && sessionId) {
    // On conference end, ensure endTime set then reconcile
    if (/conference\.v2\.ended/i.test(eventType)) {
      await ClassSession.updateOne(
        { _id: sessionId, endTime: null },
        { $set: { endTime: new Date(), meetReconcileStatus: "pending" } }
      );
    }
    if (conferenceName) {
      await ClassSession.updateOne(
        { _id: sessionId },
        { $set: { conferenceRecordName: conferenceName } }
      );
    }
    reconcile = await reconcileClassSession(sessionId);
  }

  return {
    ok: true,
    eventType: eventType || null,
    spaceName,
    sessionId,
    reconcile,
  };
}

function extractSpaceFromTarget(target) {
  if (!target) return null;
  const m = String(target).match(/meet\.googleapis\.com\/(spaces\/[^/\s]+)/i);
  return m?.[1] || null;
}

/**
 * Decode Pub/Sub push body: { message: { data: base64, attributes } }
 */
export function decodePubSubPushBody(body) {
  if (!body) return null;
  if (body.message?.data) {
    try {
      const raw = Buffer.from(body.message.data, "base64").toString("utf8");
      const parsed = JSON.parse(raw);
      return {
        ...parsed,
        type: body.message.attributes?.ce_type || parsed.type,
        messageId: body.message.messageId,
      };
    } catch {
      return {
        type: body.message.attributes?.ce_type,
        raw: body.message.data,
      };
    }
  }
  // Direct CloudEvents JSON
  return body;
}
