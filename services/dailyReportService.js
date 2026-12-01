import Batch from "../models/Batch.js";
import ClassSession from "../models/ClassSession.js";
import PendingUser from "../models/PendingUser.js";

const zonedParts = (date, timeZone = "Asia/Kolkata") => {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "long",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const map = {};
  for (const part of parts) {
    if (part.type !== "literal") map[part.type] = part.value;
  }
  return map;
};

/** Parse YYYY-MM-DD as an Asia/Kolkata calendar day; default = today IST */
export const resolveReportDay = (dateInput, timeZone = "Asia/Kolkata") => {
  const nowParts = zonedParts(new Date(), timeZone);
  let year = Number(nowParts.year);
  let month = Number(nowParts.month);
  let day = Number(nowParts.day);

  const raw = String(dateInput || "").trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (match) {
    year = Number(match[1]);
    month = Number(match[2]);
    day = Number(match[3]);
  }

  const dateKey = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const startUtc = new Date(`${dateKey}T00:00:00+05:30`);
  const endUtc = new Date(`${dateKey}T23:59:59.999+05:30`);
  const weekday = zonedParts(new Date(`${dateKey}T12:00:00+05:30`), timeZone).weekday;

  return { dateKey, startUtc, endUtc, weekday, timeZone, year, month, day };
};

const sessionDateKey = (session, timeZone) => {
  const when = session.startTime || session.date;
  if (!when) return null;
  const parts = zonedParts(new Date(when), timeZone);
  return `${parts.year}-${parts.month}-${parts.day}`;
};

const summarizeAttendance = (attendance = []) => {
  let present = 0;
  let late = 0;
  let absent = 0;
  for (const entry of attendance) {
    if (entry.status === "Present") present += 1;
    else if (entry.status === "Late") late += 1;
    else absent += 1;
  }
  const total = attendance.length;
  const attended = present + late;
  return {
    present,
    late,
    absent,
    total,
    rate: total > 0 ? Math.round((attended / total) * 100) : 0,
  };
};

const mapSessionRow = (session, timeZone) => {
  const summary = summarizeAttendance(session.attendance || []);
  let durationMinutes = null;
  if (session.startTime && session.endTime) {
    durationMinutes = Math.round(
      (new Date(session.endTime) - new Date(session.startTime)) / 60000
    );
  }
  return {
    sessionId: session._id,
    batchId: session.batch?._id || session.batch,
    batchName: session.batch?.name || "Batch",
    trainerId: session.trainer?._id || session.trainer,
    trainerName: session.trainer?.name || "Trainer",
    startTime: session.startTime,
    endTime: session.endTime,
    isLive: !session.endTime,
    durationMinutes,
    attendance: summary,
  };
};

/**
 * Build a daily academy report for admin / trainer / student scopes.
 * @param {{ date?: string, trainerId?: string, studentId?: string }} opts
 */
export async function buildDailyReport(opts = {}) {
  const { dateKey, startUtc, endUtc, weekday, timeZone } = resolveReportDay(opts.date);
  const trainerId = opts.trainerId ? String(opts.trainerId) : null;
  const studentId = opts.studentId ? String(opts.studentId) : null;

  const batchQuery = {
    status: { $in: ["upcoming", "active"] },
  };
  if (trainerId) {
    batchQuery["trainers.trainer"] = trainerId;
  }
  if (studentId) {
    batchQuery.students = studentId;
  }

  const batches = await Batch.find(batchQuery)
    .select("name status daysOfWeek classTiming meetLink trainers students")
    .populate("trainers.trainer", "name email")
    .lean();

  const scheduledBatches = batches
    .filter((b) => Array.isArray(b.daysOfWeek) && b.daysOfWeek.includes(weekday))
    .map((b) => ({
      batchId: b._id,
      batchName: b.name,
      status: b.status,
      timing: b.classTiming
        ? `${b.classTiming.startTime || ""}${b.classTiming.endTime ? `–${b.classTiming.endTime}` : ""}`
        : "",
      meetLink: b.meetLink || "",
      trainers: (b.trainers || [])
        .map((t) => t.trainer?.name || null)
        .filter(Boolean),
      studentCount: (b.students || []).length,
    }));

  const dayRange = { $gte: startUtc, $lte: endUtc };
  const sessionQuery = {
    $or: [{ startTime: dayRange }, { date: dayRange }],
  };

  // Trainer scope: sessions they host OR sessions in their assigned batches
  if (trainerId) {
    const trainerBatchIds = batches.map((b) => b._id);
    sessionQuery.$and = [
      {
        $or: [
          { trainer: trainerId },
          ...(trainerBatchIds.length ? [{ batch: { $in: trainerBatchIds } }] : []),
        ],
      },
    ];
  }

  let sessions = await ClassSession.find(sessionQuery)
    .populate("batch", "name")
    .populate("trainer", "name email")
    .populate("attendance.student", "name email")
    .sort({ startTime: 1 })
    .lean();

  // Keep only sessions whose local date matches dateKey
  sessions = sessions.filter((s) => sessionDateKey(s, timeZone) === dateKey);

  if (studentId) {
    sessions = sessions.filter((s) =>
      (s.attendance || []).some((a) => String(a.student?._id || a.student) === studentId)
    );
  }

  const sessionRows = sessions.map((s) => mapSessionRow(s, timeZone));

  let totals = { present: 0, late: 0, absent: 0, total: 0, sessions: sessionRows.length };
  for (const row of sessionRows) {
    totals.present += row.attendance.present;
    totals.late += row.attendance.late;
    totals.absent += row.attendance.absent;
    totals.total += row.attendance.total;
  }
  totals.rate =
    totals.total > 0
      ? Math.round(((totals.present + totals.late) / totals.total) * 100)
      : 0;

  let studentDay = null;
  if (studentId) {
    const entries = [];
    for (const session of sessions) {
      const entry = (session.attendance || []).find(
        (a) => String(a.student?._id || a.student) === studentId
      );
      if (!entry) continue;
      entries.push({
        sessionId: session._id,
        batchId: session.batch?._id || session.batch,
        batchName: session.batch?.name || "Batch",
        trainerName: session.trainer?.name || "Trainer",
        startTime: session.startTime,
        endTime: session.endTime,
        status: entry.status,
        joinedAt: entry.joinedAt || null,
      });
    }
    const present = entries.filter((e) => e.status === "Present").length;
    const late = entries.filter((e) => e.status === "Late").length;
    const absent = entries.filter((e) => e.status === "Absent").length;
    studentDay = {
      entries,
      summary: {
        present,
        late,
        absent,
        total: entries.length,
        rate:
          entries.length > 0
            ? Math.round(((present + late) / entries.length) * 100)
            : 0,
      },
    };
  }

  let pendingApprovals = 0;
  if (!trainerId && !studentId) {
    pendingApprovals = await PendingUser.countDocuments({ status: "pending" });
  }

  return {
    dateKey,
    weekday,
    timezone: timeZone,
    pendingApprovals,
    scheduledBatches,
    sessions: sessionRows,
    totals,
    studentDay,
  };
}

export async function buildDailyReportEmailBody(report) {
  const lines = [
    `Daily report for ${report.dateKey} (${report.weekday})`,
    "",
    `Pending approvals: ${report.pendingApprovals}`,
    `Classes scheduled: ${report.scheduledBatches.length}`,
    `Sessions held: ${report.totals.sessions}`,
    `Attendance today: ${report.totals.rate}% (${report.totals.present + report.totals.late}/${report.totals.total})`,
  ];

  if (report.scheduledBatches.length) {
    lines.push("", "Scheduled batches:");
    for (const b of report.scheduledBatches.slice(0, 12)) {
      lines.push(`- ${b.batchName}${b.timing ? ` (${b.timing})` : ""}`);
    }
  }

  if (report.sessions.length) {
    lines.push("", "Sessions:");
    for (const s of report.sessions.slice(0, 12)) {
      lines.push(
        `- ${s.batchName}: ${s.attendance.rate}% (${s.attendance.present}P/${s.attendance.late}L/${s.attendance.absent}A)${s.isLive ? " · LIVE" : ""}`
      );
    }
  }

  return lines.join("\n");
}

export { zonedParts };
