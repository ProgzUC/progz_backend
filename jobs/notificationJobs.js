import Batch from "../models/Batch.js";
import ClassSession from "../models/ClassSession.js";
import PendingUser from "../models/PendingUser.js";
import User from "../models/User.js";
import logger from "../utils/logger.js";
import {
  NOTIFICATION_TYPES,
  dispatch,
  notifyAdminsQuiet,
} from "../services/notificationService.js";
import {
  parseClassHm,
  classZonedParts,
  isSessionCurrentlyLive,
  getNextClassDate,
} from "../utils/getNextClassDate.js";

const ATTENDANCE_THRESHOLD = Number(process.env.ATTENDANCE_WARNING_THRESHOLD || 75);
const MIN_SESSIONS = Number(process.env.ATTENDANCE_WARNING_MIN_SESSIONS || 3);
/** Email students + trainers this many minutes before class start (IST). */
const REMINDER_LEAD_MINUTES = Number(process.env.CLASS_REMINDER_LEAD_MINUTES || 10);
/** Tiny backup window after start if the pre-class cron tick was missed — NOT mid-class. */
const REMINDER_GRACE_MINUTES = Number(process.env.CLASS_REMINDER_GRACE_MINUTES || 5);
/** Minutes after scheduled start during which cron may auto-create a session */
const AUTO_START_WINDOW_MINUTES = Number(process.env.CLASS_AUTO_START_WINDOW_MINUTES || 20);

const zonedParts = (date, timeZone) => classZonedParts(date, timeZone || "Asia/Kolkata");

const isoWeekKey = (date, timeZone) => {
  const parts = zonedParts(date, timeZone);
  const local = new Date(`${parts.year}-${parts.month}-${parts.day}T12:00:00Z`);
  const dayNum = local.getUTCDay() || 7;
  local.setUTCDate(local.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(local.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((local - yearStart) / 86400000 + 1) / 7);
  return `${local.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
};

const parseHm = parseClassHm;

const minutesUntilClass = (batch, now = new Date()) => {
  const days = batch.daysOfWeek || [];
  if (!days.length) return null;
  // Class schedule is always India Standard Time
  const tz = "Asia/Kolkata";
  const start = parseHm(batch.classTiming?.startTime);
  if (!start) return null;

  const parts = zonedParts(now, tz);
  if (!days.includes(parts.weekday)) return null;

  const nowMinutes = Number(parts.hour) * 60 + Number(parts.minute);
  const classMinutes = start.hour * 60 + start.minute;
  return classMinutes - nowMinutes;
};

const localDateKey = (date, timeZone) => {
  const parts = zonedParts(date, timeZone);
  return `${parts.year}-${parts.month}-${parts.day}`;
};

const sessionExistsForDateKey = async (batchId, dateKey, timeZone) => {
  const since = new Date(Date.now() - 36 * 60 * 60 * 1000);
  const sessions = await ClassSession.find({
    batch: batchId,
    startTime: { $gte: since },
  })
    .select("startTime")
    .lean();

  return sessions.some((session) => {
    const key = localDateKey(new Date(session.startTime), timeZone);
    return key === dateKey;
  });
};

/**
 * At scheduled class time, create a ClassSession (Absent roster) so meet-link
 * Join can auto-mark attendance without waiting for trainer Start.
 */
export const runAutoStartSessions = async () => {
  const batches = await Batch.find({
    status: { $in: ["upcoming", "active"] },
    daysOfWeek: { $exists: true, $ne: [] },
    "classTiming.startTime": { $exists: true, $ne: "" },
    meetLink: { $exists: true, $ne: "" },
    students: { $exists: true, $ne: [] },
    trainers: { $exists: true, $ne: [] },
  })
    .select("name students trainers classTiming daysOfWeek meetLink status")
    .lean();

  let started = 0;
  for (const batch of batches) {
    const remaining = minutesUntilClass(batch);
    if (remaining == null || remaining > 0 || remaining < -AUTO_START_WINDOW_MINUTES) {
      continue;
    }

    const trainerId =
      batch.trainers?.[0]?.trainer?._id || batch.trainers?.[0]?.trainer;
    if (!trainerId) continue;

    const studentIds = (batch.students || [])
      .map((s) => s._id || s)
      .filter(Boolean);
    if (!studentIds.length) continue;

    const tz = batch.classTiming?.timezone || "Asia/Kolkata";
    const dateKey = localDateKey(new Date(), tz);

    const active = await ClassSession.findOne({
      batch: batch._id,
      endTime: null,
    })
      .select("_id")
      .lean();
    if (active) continue;

    if (await sessionExistsForDateKey(batch._id, dateKey, tz)) continue;

    const now = new Date();
    await ClassSession.create({
      batch: batch._id,
      trainer: trainerId,
      date: now,
      startTime: now,
      trainerJoinedAt: null,
      attendance: studentIds.map((studentId) => ({
        student: studentId,
        status: "Absent",
        joinedAt: null,
        leftAt: null,
      })),
    });
    started += 1;
  }

  if (started) {
    logger.info(`Auto-started ${started} class session(s) for scheduled classes`);
  }
  return { sessionsStarted: started };
};

/** Format next class instant for admin message (IST). */
const formatNextClassLabel = (batch) => {
  try {
    const next = getNextClassDate(batch?.daysOfWeek, batch?.classTiming);
    if (!next) return "No upcoming class scheduled";
    return next.toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata",
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });
  } catch {
    return "See batch schedule";
  }
};

/**
 * After today's class window ends → tell admin, and include next class time.
 * Deduped once per batch per India calendar day.
 */
export const notifyAdminClassDayEnded = (batch, { reason = "ended" } = {}) => {
  if (!batch?._id) return;
  const tz = "Asia/Kolkata";
  const dateKey = localDateKey(new Date(), tz);
  const nextLabel = formatNextClassLabel(batch);
  const timing = batch.classTiming?.startTime
    ? `${batch.classTiming.startTime}${batch.classTiming.endTime ? `–${batch.classTiming.endTime}` : ""}`
    : "";
  const timingBit = timing ? ` (${timing})` : "";
  const notConducted = reason === "not-conducted";

  notifyAdminsQuiet({
    type: NOTIFICATION_TYPES.ADMIN_EVENT,
    title: notConducted
      ? `${batch.name || "Batch"} — class not conducted`
      : `${batch.name || "Batch"} class ended`,
    body: notConducted
      ? `Today's scheduled class${timingBit} was not conducted. Next class: ${nextLabel}.`
      : `Today's class${timingBit} is over. Next class: ${nextLabel}.`,
    link: "/admin/batches",
    metadata: {
      batchId: String(batch._id),
      batchName: batch.name || "",
      dateKey,
      reason: notConducted ? "not-conducted" : reason,
      nextClassLabel: nextLabel,
    },
    channels: ["in_app", "email"],
    dedupKey: `class_day_ended:${batch._id}:${dateKey}`,
    emailPrefKey: "adminEvents",
  });
};

/** Minutes past scheduled class end today (IST). Null if not a class day / no timing. */
const minutesPastClassEnd = (batch, now = new Date()) => {
  const days = batch.daysOfWeek || [];
  if (!days.length) return null;
  const tz = "Asia/Kolkata";
  const start = parseHm(batch.classTiming?.startTime);
  if (!start) return null;
  const end = parseHm(batch.classTiming?.endTime);
  const parts = zonedParts(now, tz);
  if (!days.includes(parts.weekday)) return null;

  const nowMinutes = Number(parts.hour) * 60 + Number(parts.minute);
  const endMinutes = end
    ? end.hour * 60 + end.minute
    : start.hour * 60 + start.minute + 90;
  return nowMinutes - endMinutes;
};

/**
 * After class end time: if trainer never joined today → admin alert (not conducted).
 */
export const runMissedClassAdminAlerts = async () => {
  const batches = await Batch.find({
    status: { $in: ["upcoming", "active"] },
    daysOfWeek: { $exists: true, $ne: [] },
    "classTiming.startTime": { $exists: true, $ne: "" },
  })
    .select("name students trainers classTiming daysOfWeek meetLink status")
    .lean();

  let alerted = 0;
  const tz = "Asia/Kolkata";
  const now = new Date();
  const dateKey = localDateKey(now, tz);

  for (const batch of batches) {
    const pastEnd = minutesPastClassEnd(batch, now);
    // Wait until class window is over (+5 min grace for late End Class)
    if (pastEnd == null || pastEnd < 5) continue;

    const since = new Date(Date.now() - 36 * 60 * 60 * 1000);
    const sessions = await ClassSession.find({
      batch: batch._id,
      startTime: { $gte: since },
    })
      .select("startTime trainerJoinedAt")
      .lean();

    const todays = sessions.filter(
      (s) => localDateKey(new Date(s.startTime), tz) === dateKey
    );
    const conducted = todays.some((s) => Boolean(s.trainerJoinedAt));
    if (conducted) continue;

    notifyAdminClassDayEnded(batch, { reason: "not-conducted" });
    alerted += 1;
  }

  if (alerted) {
    logger.info(`Missed-class admin alerts: ${alerted} batch(es)`);
  }
  return { alerted };
};

/**
 * Close leftover ClassSessions that are still open after the class day / window.
 * Prevents student LIVE NOW popup from sticking on the wrong batch.
 */
export const runAutoEndStaleSessions = async () => {
  const openSessions = await ClassSession.find({ endTime: null })
    .populate("batch", "name classTiming daysOfWeek")
    .select("_id batch startTime trainerJoinedAt")
    .lean();

  let ended = 0;
  const now = new Date();

  for (const session of openSessions) {
    const batch = session.batch;
    if (!batch) {
      await ClassSession.updateOne({ _id: session._id }, { $set: { endTime: now } });
      ended += 1;
      continue;
    }

    if (isSessionCurrentlyLive(session, batch, now)) continue;

    await ClassSession.updateOne({ _id: session._id }, { $set: { endTime: now } });
    ended += 1;
    const reason = session.trainerJoinedAt ? "auto-ended" : "not-conducted";
    notifyAdminClassDayEnded(batch, { reason });
    // Meet reconcile runs on the 5-min cron; mark pending explicitly
    await ClassSession.updateOne(
      { _id: session._id },
      { $set: { meetReconcileStatus: "pending" } }
    );
  }

  if (ended) {
    logger.info(`Auto-ended ${ended} stale class session(s)`);
  }
  return { sessionsEnded: ended };
};

export const runClassReminders = async () => {
  const batches = await Batch.find({
    status: { $in: ["upcoming", "active"] },
    daysOfWeek: { $exists: true, $ne: [] },
    "classTiming.startTime": { $exists: true, $ne: "" },
  })
    .select("name students trainers classTiming daysOfWeek meetLink status")
    .lean();

  let sent = 0;
  for (const batch of batches) {
    const remaining = minutesUntilClass(batch);
    if (remaining == null) continue;

    const tz = "Asia/Kolkata";

    // Only ~10 min before class (students + trainers). Short grace if that tick was missed.
    // Do NOT email mid-class (that caused 10:00 class → 10:40 "has started" mail).
    const inPreWindow = remaining > 0 && remaining <= REMINDER_LEAD_MINUTES;
    const inGraceWindow = remaining <= 0 && remaining >= -REMINDER_GRACE_MINUTES;
    if (!inPreWindow && !inGraceWindow) continue;

    const dateKey = localDateKey(new Date(), tz);
    const studentIds = (batch.students || []).map((s) => s._id || s).filter(Boolean);
    const trainerIds = (batch.trainers || [])
      .map((t) => t.trainer?._id || t.trainer)
      .filter(Boolean);
    if (!studentIds.length && !trainerIds.length) continue;

    const timing = `${batch.classTiming.startTime}${batch.classTiming.endTime ? `–${batch.classTiming.endTime}` : ""}`;
    const meet = batch.meetLink ? ` Meeting link is ready in the portal.` : "";
    const batchId = String(batch._id);
    const metadata = {
      batchId,
      startTime: batch.classTiming.startTime,
      dateKey,
      remaining,
    };

    const started = remaining <= 0;
    const title = started
      ? `${batch.name} has started`
      : `${batch.name} starts in ${remaining} min`;
    const body = started
      ? `Class is live now (${timing}). Join from the portal to mark attendance.${meet}`
      : `Class begins at ${timing} today (in about ${remaining} minutes).${meet}`;

    // Persist in_app (hidden from bell) so dedup works; email is the user-facing channel
    if (studentIds.length) {
      await dispatch({
        userIds: studentIds.map(String),
        type: NOTIFICATION_TYPES.CLASS_REMINDER,
        title,
        body,
        link: `/student-dashboard/my-courses?joinBatch=${batchId}`,
        ctaLabel: "Join Class",
        metadata,
        channels: ["in_app", "email"],
        dedupKey: `class_reminder:${batch._id}:${dateKey}:student`,
      });
    }

    if (trainerIds.length) {
      await dispatch({
        userIds: trainerIds.map(String),
        type: NOTIFICATION_TYPES.CLASS_REMINDER,
        title,
        body,
        link: `/trainer-dashboard/?joinBatch=${batchId}`,
        ctaLabel: "Join Class",
        metadata,
        channels: ["in_app", "email"],
        dedupKey: `class_reminder:${batch._id}:${dateKey}:trainer`,
      });
    }

    sent += 1;
  }

  if (sent) logger.info(`Class reminders dispatched for ${sent} batch(es)`);
  return { batchesNotified: sent };
};

const attendanceStatsForStudents = async (studentIds) => {
  const ids = [...new Set(studentIds.map(String).filter(Boolean))];
  if (!ids.length) return [];

  const sessions = await ClassSession.find({
    "attendance.student": { $in: ids },
    endTime: { $ne: null },
  })
    .select("batch attendance")
    .populate("batch", "name")
    .lean();

  const stats = new Map();
  for (const id of ids) {
    stats.set(id, { total: 0, present: 0, late: 0, absent: 0, batchName: "", batchId: "" });
  }

  for (const session of sessions) {
    for (const entry of session.attendance || []) {
      const id = String(entry.student);
      const row = stats.get(id);
      if (!row) continue;
      row.total += 1;
      if (entry.status === "Present") row.present += 1;
      else if (entry.status === "Late") row.late += 1;
      else row.absent += 1;
      if (session.batch) {
        row.batchName = session.batch.name || row.batchName;
        row.batchId = String(session.batch._id || session.batch);
      }
    }
  }

  return ids.map((id) => {
    const row = stats.get(id);
    const attended = row.present + row.late;
    const percentage = row.total > 0 ? Math.round((attended / row.total) * 100) : 100;
    return { studentId: id, ...row, percentage };
  });
};

export const warnAtRiskStudents = async (studentIds, { force = false } = {}) => {
  const stats = await attendanceStatsForStudents(studentIds);
  const atRisk = stats.filter(
    (s) => s.total >= MIN_SESSIONS && s.percentage < ATTENDANCE_THRESHOLD
  );
  if (!atRisk.length) return { warned: 0 };

  const weekKey = isoWeekKey(new Date(), "Asia/Kolkata");
  for (const row of atRisk) {
    await dispatch({
      userIds: [row.studentId],
      type: NOTIFICATION_TYPES.ATTENDANCE_WARNING,
      title: "Your attendance needs attention",
      body: `Your attendance is ${row.percentage}%${row.batchName ? ` in ${row.batchName}` : ""}. Please join upcoming classes to stay on track.`,
      link: "/student-dashboard/my-attendance",
      metadata: {
        percentage: row.percentage,
        total: row.total,
        batchId: row.batchId,
        batchName: row.batchName,
      },
      dedupKey: force ? null : `attendance_warning:${row.studentId}:${weekKey}`,
    });
  }
  return { warned: atRisk.length, atRisk };
};

export const runAttendanceWarnings = async () => {
  const students = await User.find({ role: "student" }).select("_id").lean();
  const result = await warnAtRiskStudents(students.map((s) => s._id));

  // Intentionally no daily trainer/admin in-app repeats for the same batch.
  // At-risk students still get a personal weekly attendance_warning.

  if (result.warned) {
    logger.info(`Attendance warnings sent to ${result.warned} student(s)`);
  }

  return result;
};

export const runWeeklyAdminDigest = async () => {
  const parts = zonedParts(new Date(), "Asia/Kolkata");
  if (parts.weekday !== "Monday") return { skipped: true };

  const [pending, students] = await Promise.all([
    PendingUser.countDocuments(),
    User.find({ role: "student" }).select("_id").lean(),
  ]);
  const atRisk = await attendanceStatsForStudents(students.map((s) => s._id));
  const atRiskCount = atRisk.filter(
    (s) => s.total >= MIN_SESSIONS && s.percentage < ATTENDANCE_THRESHOLD
  ).length;

  const todayName = parts.weekday;
  const classesToday = await Batch.countDocuments({
    status: { $in: ["upcoming", "active"] },
    daysOfWeek: todayName,
  });

  // Email-only — do not create noisy in-app bell items for admins
  notifyAdminsQuiet({
    type: NOTIFICATION_TYPES.ADMIN_EVENT,
    title: "Weekly academy digest",
    body: `${pending} pending approval${pending === 1 ? "" : "s"}, ${atRiskCount} student${atRiskCount === 1 ? "" : "s"} below attendance, ${classesToday} class batch${classesToday === 1 ? "" : "es"} meet today.`,
    link: "/admin/overview",
    metadata: { pending, atRiskCount, classesToday },
    channels: ["email"],
    dedupKey: `admin_digest:${parts.year}-${parts.month}-${parts.day}`,
    emailPrefKey: "emailDigest",
  });

  return { pending, atRiskCount, classesToday };
};

/** Evening daily summary email for admins */
export const runDailyAdminDigest = async () => {
  const { buildDailyReport, buildDailyReportEmailBody } = await import(
    "../services/dailyReportService.js"
  );
  const report = await buildDailyReport({});
  const body = await buildDailyReportEmailBody(report);

  notifyAdminsQuiet({
    type: NOTIFICATION_TYPES.ADMIN_EVENT,
    title: `Daily report · ${report.dateKey}`,
    body,
    link: "/admin/reports/daily",
    metadata: {
      dateKey: report.dateKey,
      pendingApprovals: report.pendingApprovals,
      scheduled: report.scheduledBatches.length,
      sessions: report.totals.sessions,
      attendanceRate: report.totals.rate,
    },
    channels: ["email"],
    dedupKey: `admin_daily:${report.dateKey}`,
    emailPrefKey: "emailDigest",
  });

  logger.info(
    `Daily admin digest sent for ${report.dateKey} (${report.totals.sessions} session(s))`
  );
  return report;
};

export { isoWeekKey, minutesUntilClass, localDateKey };
