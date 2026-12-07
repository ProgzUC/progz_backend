import ClassSession from "../../models/ClassSession.js";
import Batch from "../../models/Batch.js";
import User from "../../models/User.js";
import {
  isGoogleMeetConfigured,
  listConferenceRecords,
  listParticipants,
  listParticipantSessions,
  listConferenceRecordings,
  parseMeetingCodeFromLink,
} from "./client.js";

const LATE_GRACE_MINUTES = 10;
/** Minimum fraction of scheduled class length to count as Present/Late */
const MIN_ATTEND_FRACTION = 0.5;

function parseHmToMinutes(hm) {
  const m = String(hm || "").match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function scheduledDurationMinutes(batch) {
  const start = parseHmToMinutes(batch?.classTiming?.startTime);
  const end = parseHmToMinutes(batch?.classTiming?.endTime);
  if (start == null || end == null) return null;
  let diff = end - start;
  if (diff <= 0) diff += 24 * 60;
  return diff;
}

function sessionDurationMinutes(start, end) {
  if (!start || !end) return 0;
  return Math.max(0, Math.round((new Date(end) - new Date(start)) / 60000));
}

function pickConferenceForSession(records, session) {
  if (!records?.length) return null;
  const sessionStart = new Date(session.startTime).getTime();
  const sessionEnd = session.endTime
    ? new Date(session.endTime).getTime()
    : sessionStart + 3 * 60 * 60 * 1000;
  const windowPad = 30 * 60 * 1000;

  let best = null;
  let bestScore = Infinity;

  for (const rec of records) {
    const start =
      rec.startTime ||
      rec.start_time ||
      rec.earliestStartTime ||
      rec.earliest_start_time;
    const end = rec.endTime || rec.end_time || rec.latestEndTime || rec.latest_end_time;
    if (!start) continue;
    const s = new Date(start).getTime();
    const e = end ? new Date(end).getTime() : s;
    // Overlap with session window (±30m)
    const overlaps = s <= sessionEnd + windowPad && e >= sessionStart - windowPad;
    if (!overlaps) continue;
    const score = Math.abs(s - sessionStart);
    if (score < bestScore) {
      bestScore = score;
      best = rec;
    }
  }

  return best || records[0] || null;
}

function participantEmail(participant) {
  const signedIn =
    participant?.signedinUser?.user ||
    participant?.signedInUser?.user ||
    participant?.signed_in_user?.user;
  // users/email or bare email
  if (!signedIn) {
    const anon = participant?.anonymousUser?.displayName || participant?.anonymous_user?.displayName;
    return anon ? null : null;
  }
  const raw = String(signedIn);
  if (raw.includes("@")) {
    return raw.replace(/^users\//i, "").toLowerCase();
  }
  // Resource name users/{id} — email may be in displayName elsewhere
  const display =
    participant?.signedinUser?.displayName ||
    participant?.signedInUser?.displayName ||
    participant?.signed_in_user?.display_name;
  if (display && String(display).includes("@")) {
    return String(display).toLowerCase();
  }
  return null;
}

async function attendedMinutesForParticipant(participantName) {
  try {
    const sessions = await listParticipantSessions(participantName);
    let totalMs = 0;
    let firstJoin = null;
    let lastLeave = null;
    for (const ps of sessions) {
      const start = ps.startTime || ps.start_time;
      const end = ps.endTime || ps.end_time;
      if (!start) continue;
      const s = new Date(start);
      const e = end ? new Date(end) : new Date();
      totalMs += Math.max(0, e - s);
      if (!firstJoin || s < firstJoin) firstJoin = s;
      if (!lastLeave || e > lastLeave) lastLeave = e;
    }
    return {
      minutes: Math.round(totalMs / 60000),
      joinedAt: firstJoin,
      leftAt: lastLeave,
    };
  } catch {
    return { minutes: 0, joinedAt: null, leftAt: null };
  }
}

function statusFromMeet({ joinedAt, minutes, conferenceStart, scheduledMinutes }) {
  if (!joinedAt || minutes <= 0) return "Absent";
  const need = Math.max(1, Math.round((scheduledMinutes || 60) * MIN_ATTEND_FRACTION));
  if (minutes < need) return "Absent";
  const graceMs = LATE_GRACE_MINUTES * 60 * 1000;
  const base = conferenceStart ? new Date(conferenceStart) : null;
  if (base && new Date(joinedAt) - base > graceMs) return "Late";
  return "Present";
}

function pickBestRecording(recordings) {
  if (!recordings?.length) return null;
  const ready = recordings.find((r) => {
    const state = String(r.state || "").toUpperCase();
    return state === "FILE_GENERATED" || state === "GENERATED";
  });
  return ready || recordings[0];
}

function applyRecordingToSession(session, recording) {
  if (!recording) return false;
  const dest = recording.driveDestination || recording.drive_destination || {};
  const fileId = dest.file || dest.fileId || null;
  const exportUri = dest.exportUri || dest.export_uri || null;
  const url =
    exportUri ||
    (fileId ? `https://drive.google.com/file/d/${String(fileId).replace(/^files\//, "")}/view` : null);

  session.meetRecordingName = recording.name || null;
  session.meetRecordingDriveFileId = fileId ? String(fileId).replace(/^files\//, "") : null;
  session.meetRecordingUrl = url;
  session.meetRecordingState = recording.state || null;
  session.meetRecordingSyncedAt = new Date();
  return Boolean(url);
}

/**
 * Pull Meet conference + participants into one ClassSession.
 */
export async function reconcileClassSession(sessionId) {
  if (!isGoogleMeetConfigured()) {
    await ClassSession.updateOne(
      { _id: sessionId },
      {
        $set: {
          meetReconcileStatus: "skipped",
          meetReconcileError: "Google Meet not configured",
          meetReconciledAt: new Date(),
        },
      }
    );
    return { ok: false, skipped: "not_configured" };
  }

  const session = await ClassSession.findById(sessionId);
  if (!session) return { ok: false, error: "session_not_found" };

  const batch = await Batch.findById(session.batch).lean();
  if (!batch) {
    session.meetReconcileStatus = "error";
    session.meetReconcileError = "batch_not_found";
    session.meetReconciledAt = new Date();
    await session.save();
    return { ok: false, error: "batch_not_found" };
  }

  let spaceName = batch.meetSpaceName;
  if (!spaceName && batch.meetLink) {
    // Without space name, filter by meeting code is limited; try listing recent for org via empty filter is too broad.
    // Prefer space name — if missing, mark no_conference after attempt.
  }

  try {
    let records = [];
    if (spaceName) {
      records = await listConferenceRecords({ spaceName });
    }

    const conference = pickConferenceForSession(records, session);
    if (!conference?.name) {
      session.meetReconcileStatus = "no_conference";
      session.meetReconcileError = spaceName
        ? "No conference record overlapping this session"
        : "Batch has no meetSpaceName — create Meet via Progz or set space metadata";
      session.meetReconciledAt = new Date();
      session.meetConductStatus = "not_conducted";
      session.scheduledDurationMinutes = scheduledDurationMinutes(batch);
      await session.save();
      return { ok: false, skipped: "no_conference" };
    }

    const confStart =
      conference.startTime ||
      conference.start_time ||
      conference.earliestStartTime ||
      conference.earliest_start_time;
    const confEnd =
      conference.endTime ||
      conference.end_time ||
      conference.latestEndTime ||
      conference.latest_end_time;

    session.conferenceRecordName = conference.name;
    session.meetActualStart = confStart ? new Date(confStart) : null;
    session.meetActualEnd = confEnd ? new Date(confEnd) : null;
    session.meetDurationMinutes = sessionDurationMinutes(
      session.meetActualStart,
      session.meetActualEnd
    );

    const participants = await listParticipants(conference.name);
    const emailToMeet = new Map();

    for (const p of participants) {
      const email = participantEmail(p);
      const name = p.name;
      if (!name) continue;
      const stats = await attendedMinutesForParticipant(name);
      if (email) {
        emailToMeet.set(email.toLowerCase(), { ...stats, email });
      }
    }

    const studentIds = (session.attendance || []).map((a) => a.student);
    const users = await User.find({ _id: { $in: studentIds } })
      .select("email")
      .lean();
    const idToEmail = new Map(users.map((u) => [String(u._id), String(u.email || "").toLowerCase()]));

    const scheduledMinutes =
      scheduledDurationMinutes(batch) || session.meetDurationMinutes || 60;
    const matchedEmails = new Set();

    for (const entry of session.attendance) {
      const email = idToEmail.get(String(entry.student));
      const meet = email ? emailToMeet.get(email) : null;
      if (meet) {
        matchedEmails.add(email);
        entry.meetEmail = meet.email;
        entry.meetJoinedAt = meet.joinedAt;
        entry.meetLeftAt = meet.leftAt;
        entry.meetAttendedMinutes = meet.minutes;
        if (meet.leftAt) entry.leftAt = meet.leftAt;
        if (meet.joinedAt && !entry.joinedAt) entry.joinedAt = meet.joinedAt;
        entry.status = statusFromMeet({
          joinedAt: meet.joinedAt,
          minutes: meet.minutes,
          conferenceStart: session.meetActualStart || session.startTime,
          scheduledMinutes,
        });
      } else {
        entry.meetEmail = email || null;
        entry.meetJoinedAt = null;
        entry.meetLeftAt = null;
        entry.meetAttendedMinutes = 0;
        // Meet is source of truth when conference exists: mark Absent if never in Meet
        entry.status = "Absent";
      }
    }

    const unmatched = [];
    for (const [email] of emailToMeet) {
      if (!matchedEmails.has(email)) unmatched.push(email);
    }
    session.meetUnmatchedEmails = unmatched;
    session.meetReconcileStatus = "synced";
    session.meetReconcileError = null;
    session.meetReconciledAt = new Date();

    // Trainer duration accountability (ChatGPT plan KPIs)
    const scheduled = scheduledDurationMinutes(batch);
    session.scheduledDurationMinutes = scheduled;
    if (!session.meetDurationMinutes) {
      session.meetConductStatus = "not_conducted";
      session.meetDurationShortfallMinutes = scheduled;
      session.meetStartDelayMinutes = null;
    } else {
      const shortfall =
        scheduled != null ? Math.max(0, scheduled - session.meetDurationMinutes) : 0;
      session.meetDurationShortfallMinutes = shortfall;
      // Delay vs Progz session start (portal)
      session.meetStartDelayMinutes =
        session.meetActualStart && session.startTime
          ? Math.max(
              0,
              Math.round(
                (new Date(session.meetActualStart) - new Date(session.startTime)) / 60000
              )
            )
          : null;
      if (scheduled != null && session.meetDurationMinutes > scheduled + 10) {
        session.meetConductStatus = "extended";
      } else if (shortfall >= Math.max(10, Math.round((scheduled || 60) * 0.25))) {
        session.meetConductStatus = "short";
      } else if ((session.meetStartDelayMinutes || 0) >= LATE_GRACE_MINUTES) {
        session.meetConductStatus = "delayed";
      } else {
        session.meetConductStatus = "conducted";
      }
    }

    // Recording may finish after conference — pull Drive link when available
    let recordingAttached = false;
    try {
      const recordings = await listConferenceRecordings(conference.name);
      recordingAttached = applyRecordingToSession(session, pickBestRecording(recordings));
    } catch (recErr) {
      console.warn(
        `Meet recording fetch failed for session ${sessionId}:`,
        recErr.message || recErr
      );
    }

    await session.save();

    return {
      ok: true,
      conference: conference.name,
      matched: matchedEmails.size,
      unmatched: unmatched.length,
      meetDurationMinutes: session.meetDurationMinutes,
      recordingAttached,
      meetRecordingUrl: session.meetRecordingUrl || null,
    };
  } catch (error) {
    session.meetReconcileStatus = "error";
    session.meetReconcileError = error.message || "reconcile_failed";
    session.meetReconciledAt = new Date();
    await session.save();
    console.error(`Meet reconcile failed for session ${sessionId}:`, error.message || error);
    return { ok: false, error: error.message };
  }
}

/**
 * Reconcile recently ended sessions that are still pending / errored / no_conference.
 */
export async function runMeetAttendanceReconcile({ lookbackHours = 12, limit = 40 } = {}) {
  if (!isGoogleMeetConfigured()) {
    return { processed: 0, skipped: "not_configured" };
  }

  const since = new Date(Date.now() - lookbackHours * 60 * 60 * 1000);
  const sessions = await ClassSession.find({
    endTime: { $ne: null, $gte: since },
    $or: [
      { meetReconcileStatus: { $in: ["pending", "error", "no_conference"] } },
      { meetReconcileStatus: { $exists: false } },
      { meetReconcileStatus: null },
      // Re-try when attendance synced but Drive recording not ready yet
      {
        meetReconcileStatus: "synced",
        $or: [{ meetRecordingUrl: null }, { meetRecordingUrl: "" }, { meetRecordingUrl: { $exists: false } }],
      },
    ],
  })
    .sort({ endTime: -1 })
    .limit(limit)
    .select("_id")
    .lean();

  let synced = 0;
  let failed = 0;
  for (const s of sessions) {
    const result = await reconcileClassSession(s._id);
    if (result.ok) synced += 1;
    else failed += 1;
  }

  return { processed: sessions.length, synced, failed };
}

/** Extra JSON fields for existing APIs (UI may ignore). */
export function meetSessionEnrichment(session) {
  if (!session) return {};
  const attendance = session.attendance || [];
  const withMeet = attendance.filter((a) => (a.meetAttendedMinutes || 0) > 0);
  const presentLike = attendance.filter(
    (a) => a.status === "Present" || a.status === "Late"
  ).length;
  const total = attendance.length;
  const scheduled =
    session.batch && typeof session.batch === "object"
      ? scheduledDurationMinutes(session.batch)
      : null;

  return {
    meetDurationMinutes: session.meetDurationMinutes ?? null,
    meetActualStart: session.meetActualStart ?? null,
    meetActualEnd: session.meetActualEnd ?? null,
    meetReconcileStatus: session.meetReconcileStatus ?? null,
    meetReconciledAt: session.meetReconciledAt ?? null,
    scheduledDurationMinutes: scheduled,
    meetAttendancePercentage:
      total > 0 ? Math.round((presentLike / total) * 100) : null,
    meetParticipantsMatched: withMeet.length,
    meetUnmatchedEmails: session.meetUnmatchedEmails || [],
    meetRecordingUrl: session.meetRecordingUrl ?? null,
    meetRecordingState: session.meetRecordingState ?? null,
    meetRecordingDriveFileId: session.meetRecordingDriveFileId ?? null,
    meetConductStatus: session.meetConductStatus ?? null,
    meetDurationShortfallMinutes: session.meetDurationShortfallMinutes ?? null,
    meetStartDelayMinutes: session.meetStartDelayMinutes ?? null,
  };
}

export { parseMeetingCodeFromLink, scheduledDurationMinutes };
