/**
 * Google Meet REST client (Meet API v2) via service account + domain-wide delegation.
 * No-ops safely when GOOGLE_MEET_ENABLED is not configured.
 */
import { JWT } from "google-auth-library";
import axios from "axios";

const MEET_SCOPE = "https://www.googleapis.com/auth/meetings.space.created";
const MEET_READONLY_SCOPE = "https://www.googleapis.com/auth/meetings.space.readonly";
/** Needed to resolve Drive file links for Meet recordings */
const DRIVE_MEET_READONLY = "https://www.googleapis.com/auth/drive.meet.readonly";
const BASE = "https://meet.googleapis.com/v2";

function normalizePrivateKey(key) {
  if (!key) return "";
  return String(key).replace(/\\n/g, "\n").trim();
}

export function isGoogleMeetConfigured() {
  if (String(process.env.GOOGLE_MEET_ENABLED || "").toLowerCase() === "false") {
    return false;
  }
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const key = normalizePrivateKey(process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY);
  const delegated = process.env.GOOGLE_MEET_DELEGATED_USER;
  return Boolean(email && key && delegated);
}

async function getAccessToken() {
  const clientEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const privateKey = normalizePrivateKey(process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY);
  const subject = process.env.GOOGLE_MEET_DELEGATED_USER;

  const jwt = new JWT({
    email: clientEmail,
    key: privateKey,
    scopes: [MEET_SCOPE, MEET_READONLY_SCOPE, DRIVE_MEET_READONLY],
    subject,
  });

  const tokens = await jwt.authorize();
  if (!tokens?.access_token) {
    throw new Error("Google Meet: failed to obtain access token");
  }
  return tokens.access_token;
}

async function meetRequest(method, path, { params, data } = {}) {
  if (!isGoogleMeetConfigured()) {
    const err = new Error("Google Meet is not configured");
    err.code = "MEET_NOT_CONFIGURED";
    throw err;
  }

  const token = await getAccessToken();
  const url = path.startsWith("http") ? path : `${BASE}/${path.replace(/^\//, "")}`;

  try {
    const res = await axios({
      method,
      url,
      params,
      data,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      timeout: 30000,
    });
    return res.data;
  } catch (error) {
    const status = error.response?.status;
    const body = error.response?.data;
    const message =
      body?.error?.message ||
      body?.message ||
      error.message ||
      "Google Meet API request failed";
    const err = new Error(message);
    err.code = "MEET_API_ERROR";
    err.status = status;
    err.details = body;
    throw err;
  }
}

/**
 * Create a Meet space and return link + metadata.
 * @returns {{ meetingUri: string, meetingCode: string, spaceName: string, organizerEmail: string }}
 */
export async function createMeetSpace({ displayName } = {}) {
  const body = {
    config: {
      accessType: "OPEN",
      entryPointAccess: "ALL",
      // Auto artifacts when Workspace policy allows (recording ends up in Drive)
      artifactConfig: {
        recordingConfig: {
          autoRecordingGeneration: "ON",
        },
        transcriptionConfig: {
          autoTranscriptionGeneration: "ON",
        },
      },
    },
  };
  void displayName;

  const space = await meetRequest("POST", "spaces", { data: body });
  return {
    meetingUri: space.meetingUri || space.meeting_uri,
    meetingCode: space.meetingCode || space.meeting_code,
    spaceName: space.name,
    organizerEmail: process.env.GOOGLE_MEET_DELEGATED_USER,
  };
}

/**
 * List conference records for a space within an optional time window.
 * filter example: space.name="spaces/xxx"
 */
export async function listConferenceRecords({ spaceName, pageSize = 20 } = {}) {
  const params = { pageSize };
  if (spaceName) {
    params.filter = `space.name="${spaceName}"`;
  }
  const data = await meetRequest("GET", "conferenceRecords", { params });
  return data.conferenceRecords || data.conference_records || [];
}

export async function listParticipants(conferenceRecordName) {
  // name already includes conferenceRecords/{id}
  const data = await meetRequest("GET", `${conferenceRecordName}/participants`, {
    params: { pageSize: 100 },
  });
  return data.participants || [];
}

export async function listParticipantSessions(participantName) {
  const data = await meetRequest("GET", `${participantName}/participantSessions`, {
    params: { pageSize: 100 },
  });
  return data.participantSessions || data.participant_sessions || [];
}

/**
 * List recordings for a conference record.
 * @returns {Promise<Array<{ name?: string, state?: string, driveDestination?: object }>>}
 */
export async function listConferenceRecordings(conferenceRecordName) {
  const data = await meetRequest("GET", `${conferenceRecordName}/recordings`, {
    params: { pageSize: 20 },
  });
  return data.recordings || [];
}

/** Extract abc-defg-hij from a meet.google.com URL */
export function parseMeetingCodeFromLink(link) {
  const raw = String(link || "").trim();
  if (!raw) return null;
  const m = raw.match(/meet\.google\.com\/([a-z0-9-]+)/i);
  return m?.[1] || null;
}

export { meetRequest };
