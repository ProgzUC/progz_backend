import { createMeetSpace, isGoogleMeetConfigured, parseMeetingCodeFromLink } from "./client.js";
import { createSpaceEventSubscription } from "./events.js";

/**
 * If batch has no meetLink and Google Meet is configured, create a space and
 * fill meetLink + Meet metadata on the mongoose doc (caller must save).
 * Paste link still wins — never overwrite an existing meetLink.
 *
 * @returns {Promise<{ created: boolean, skipped?: string, error?: string, events?: object }>}
 */
export async function ensureBatchMeetLink(batch) {
  if (!batch) return { created: false, skipped: "no_batch" };

  const existing = String(batch.meetLink || "").trim();
  if (existing) {
    if (!batch.meetingCode) {
      batch.meetingCode = parseMeetingCodeFromLink(existing);
    }
    // Paste links without space name cannot subscribe; skip events
    let events = null;
    if (batch.meetSpaceName) {
      events = await createSpaceEventSubscription({
        meetSpaceName: batch.meetSpaceName,
        batchId: batch._id,
      });
    }
    return { created: false, skipped: "already_has_link", events };
  }

  if (!isGoogleMeetConfigured()) {
    return { created: false, skipped: "meet_not_configured" };
  }

  try {
    const space = await createMeetSpace({
      displayName: batch.name ? `Progz — ${batch.name}` : "Progz class",
    });
    if (!space?.meetingUri) {
      return { created: false, error: "create_space_returned_no_uri" };
    }
    batch.meetLink = space.meetingUri;
    batch.meetSpaceName = space.spaceName || null;
    batch.meetingCode = space.meetingCode || parseMeetingCodeFromLink(space.meetingUri);
    batch.meetOrganizerEmail = space.organizerEmail || process.env.GOOGLE_MEET_DELEGATED_USER || null;

    const events = await createSpaceEventSubscription({
      meetSpaceName: batch.meetSpaceName,
      batchId: batch._id,
    });

    return { created: true, events };
  } catch (error) {
    console.error("ensureBatchMeetLink failed:", error.message || error);
    return { created: false, error: error.message || "create_space_failed" };
  }
}
