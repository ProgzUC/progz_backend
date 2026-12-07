import ClassSession from "../models/ClassSession.js";
import Batch from "../models/Batch.js";
import { canManageBatch, denyAccess } from "../utils/authorizationHelpers.js";
import { warnAtRiskStudents, notifyAdminClassDayEnded } from "../jobs/notificationJobs.js";
import { buildDailyReport } from "../services/dailyReportService.js";
import { getNextClassDate } from "../utils/getNextClassDate.js";
import {
  reconcileClassSession,
  meetSessionEnrichment,
} from "../services/googleMeet/index.js";

/** Minutes after session start before a join is marked Late */
const LATE_GRACE_MINUTES = 10;

async function populateSession(sessionId) {
    return ClassSession.findById(sessionId)
        .populate("batch", "name meetLink")
        .populate("trainer", "name email")
        .populate("attendance.student", "name email");
}

function computeJoinStatus(startTime, joinedAt) {
    const graceMs = LATE_GRACE_MINUTES * 60 * 1000;
    const diff = new Date(joinedAt) - new Date(startTime);
    return diff <= graceMs ? "Present" : "Late";
}

function buildRoster(batch) {
    return (batch.students || []).map((student) => ({
        student: student._id || student,
        status: "Absent",
        joinedAt: null,
        leftAt: null,
    }));
}

function requireMeetLink(batch) {
    return Boolean(batch?.meetLink && String(batch.meetLink).trim());
}

function isJitsiMeetLink(link) {
    return /meet\.jit\.si/i.test(String(link || ""));
}

function assertGoogleMeetLink(batch, res) {
    if (!requireMeetLink(batch)) {
        res.status(400).json({ message: "No Google Meet link configured for this batch" });
        return false;
    }
    if (isJitsiMeetLink(batch.meetLink)) {
        res.status(400).json({
            message:
                "This batch still has a Jitsi link. Update the batch meet link to a Google Meet URL (https://meet.google.com/...).",
        });
        return false;
    }
    return true;
}

/**
 * @desc    Start a new class session
 * @route   POST /api/class-session/start
 * @access  Private (Trainer)
 */
export async function startClass(req, res) {
    try {
        const { batchId } = req.body;
        const trainerId = req.user.id;

        // Validate batch
        const batch = await Batch.findById(batchId).populate("students").lean();
        if (!batch) {
            return res.status(404).json({ message: "Batch not found" });
        }

        // Check if trainer is assigned to this batch
        const isTrainerAssigned = batch.trainers.some(
            (t) => String(t.trainer) === String(trainerId)
        );
        if (!isTrainerAssigned) {
            return res.status(403).json({ message: "You are not assigned to this batch" });
        }

        // Check if there's already an active session (no endTime)
        const activeSession = await ClassSession.findOne({
            batch: batchId,
            endTime: null,
        });

        if (activeSession) {
            return res.status(400).json({
                message: "There is already an active class session for this batch",
                session: activeSession,
            });
        }

        const now = new Date();

        if (!assertGoogleMeetLink(batch, res)) return;

        const session = await ClassSession.create({
            batch: batchId,
            trainer: trainerId,
            date: now,
            startTime: now,
            trainerJoinedAt: now,
            attendance: buildRoster(batch),
        });

        const populatedSession = await populateSession(session._id);
        const sessionDoc =
            typeof populatedSession?.toObject === "function"
                ? populatedSession.toObject()
                : populatedSession;
        res.status(201).json({
            ...sessionDoc,
            meetLink: batch.meetLink,
        });
    } catch (error) {
        console.error("Start class error:", error);
        res.status(500).json({ message: "Failed to start class session" });
    }
}

/**
 * @desc    Join class — records join time; trainer auto-starts session; student auto-marks attendance
 * @route   POST /api/class-session/join
 * @access  Private (Trainer / Student)
 */
export async function joinClass(req, res) {
    try {
        const { batchId } = req.body;
        const userId = req.user.id;
        const role = req.user.role;

        if (!batchId) {
            return res.status(400).json({ message: "batchId is required" });
        }

        const batch = await Batch.findById(batchId).populate("students").lean();
        if (!batch) {
            return res.status(404).json({ message: "Batch not found" });
        }

        if (!assertGoogleMeetLink(batch, res)) return;

        const now = new Date();

        // ── Trainer join: start session if needed, record trainerJoinedAt ──
        if (role === "trainer") {
            const isTrainerAssigned = batch.trainers.some(
                (t) => String(t.trainer) === String(userId)
            );
            if (!isTrainerAssigned) {
                return res.status(403).json({ message: "You are not assigned to this batch" });
            }

            let session = await ClassSession.findOne({ batch: batchId, endTime: null });

            if (!session) {
                session = await ClassSession.create({
                    batch: batchId,
                    trainer: userId,
                    date: now,
                    startTime: now,
                    trainerJoinedAt: now,
                    attendance: buildRoster(batch),
                });
            } else if (!session.trainerJoinedAt) {
                session.trainerJoinedAt = now;
                await session.save();
            }

            const populated = await populateSession(session._id);
            return res.json({
                meetLink: batch.meetLink,
                role: "trainer",
                joinedAt: populated.trainerJoinedAt,
                session: populated,
            });
        }

        // ── Student join: require active session; mark Present/Late (JWT identity) ──
        if (role === "student") {
            const isEnrolled = batch.students.some(
                (s) => String(s._id) === String(userId)
            );
            if (!isEnrolled) {
                return res.status(403).json({ message: "You are not enrolled in this batch" });
            }

            const session = await ClassSession.findOne({ batch: batchId, endTime: null });
            if (!session) {
                return res.status(400).json({
                    message: "Class has not started yet. Please wait for the trainer to start the class.",
                });
            }

            const entry = session.attendance.find(
                (e) => String(e.student) === String(userId)
            );
            if (!entry) {
                return res.status(404).json({ message: "You are not in this class session roster" });
            }

            // First join only — no duplicate Present/Late flips
            if (!entry.joinedAt) {
                entry.joinedAt = now;
                entry.status = computeJoinStatus(session.startTime, now);
                await session.save();
            }

            const populated = await populateSession(session._id);
            return res.json({
                meetLink: batch.meetLink,
                role: "student",
                joinedAt: entry.joinedAt,
                status: entry.status,
                session: populated,
            });
        }

        return res.status(403).json({ message: "Only trainers and students can join class" });
    } catch (error) {
        console.error("Join class error:", error);
        res.status(500).json({ message: "Failed to join class" });
    }
}

/**
 * @desc    Mark attendance for students
 * @route   PATCH /api/class-session/:id/attendance
 * @access  Private (Trainer)
 */
export async function markAttendance(req, res) {
    try {
        const { id } = req.params;
        const { attendance } = req.body; // [{ studentId, status }]

        if (!Array.isArray(attendance)) {
            return res.status(400).json({ message: "Attendance must be an array" });
        }

        // Find session
        const session = await ClassSession.findById(id);
        if (!session) {
            return res.status(404).json({ message: "Class session not found" });
        }

        // Verify trainer owns this session
        if (String(session.trainer) !== String(req.user.id)) {
            return res.status(403).json({ message: "Not authorized to modify this session" });
        }

        // Update attendance
        attendance.forEach((attendanceUpdate) => {
            const entry = session.attendance.find(
                (e) => String(e.student) === String(attendanceUpdate.studentId)
            );
            if (entry) {
                // Validate status
                if (["Present", "Absent", "Late"].includes(attendanceUpdate.status)) {
                    entry.status = attendanceUpdate.status;
                }
            }
        });

        await session.save();

        // Return populated session
        const populatedSession = await ClassSession.findById(session._id)
            .populate("batch", "name")
            .populate("trainer", "name email")
            .populate("attendance.student", "name email");

        res.json(populatedSession);
    } catch (error) {
        console.error("Mark attendance error:", error);
        res.status(500).json({ message: "Failed to mark attendance" });
    }
}

/**
 * @desc    End a class session
 * @route   PATCH /api/class-session/:id/end
 * @access  Private (Trainer)
 */
export async function endClass(req, res) {
    try {
        const { id } = req.params;
        const { notes } = req.body;

        // Find session
        const session = await ClassSession.findById(id);
        if (!session) {
            return res.status(404).json({ message: "Class session not found" });
        }

        // Verify trainer owns this session
        if (String(session.trainer) !== String(req.user.id)) {
            return res.status(403).json({ message: "Not authorized to modify this session" });
        }

        // Check if already ended
        if (session.endTime) {
            return res.status(400).json({ message: "Class session already ended" });
        }

        // Update session
        session.endTime = new Date();
        if (notes) {
            session.notes = notes;
        }
        await session.save();

        // Best-effort Meet participant reconcile (no UI; fills meet* fields)
        try {
            await reconcileClassSession(session._id);
        } catch (err) {
            console.error("Meet reconcile after class end failed:", err);
        }

        const studentIds = (session.attendance || []).map((entry) => entry.student);
        warnAtRiskStudents(studentIds).catch((err) => {
            console.error("Attendance warning after class end failed:", err);
        });

        // Today's class done → next class time for students; admin gets a notice
        Batch.findById(session.batch)
            .select("name classTiming daysOfWeek")
            .lean()
            .then((batch) => {
                if (batch) notifyAdminClassDayEnded(batch, { reason: "ended" });
            })
            .catch((err) => {
                console.error("Admin class-ended notify failed:", err);
            });

        // Calculate duration
        const duration = Math.floor((session.endTime - session.startTime) / 1000 / 60); // minutes

        // Return populated session with duration
        const populatedSession = await ClassSession.findById(session._id)
            .populate("batch", "name classTiming daysOfWeek")
            .populate("trainer", "name email")
            .populate("attendance.student", "name email")
            .lean();

        let nextClassAt = null;
        try {
            const batchDoc = populatedSession?.batch;
            const next = batchDoc
                ? getNextClassDate(batchDoc.daysOfWeek, batchDoc.classTiming)
                : null;
            nextClassAt = next ? next.toISOString() : null;
        } catch {
            nextClassAt = null;
        }

        res.json({
            ...populatedSession,
            duration: `${duration} minutes`,
            nextClassAt,
            ...meetSessionEnrichment(populatedSession),
        });
    } catch (error) {
        console.error("End class error:", error);
        res.status(500).json({ message: "Failed to end class session" });
    }
}

/**
 * @desc    Get class sessions for a batch
 * @route   GET /api/class-session/batch/:batchId
 * @access  Private (Trainer/Admin)
 */
export async function getClassSessions(req, res) {
    try {
        const { batchId } = req.params;
        const { startDate, endDate } = req.query;

        const batch = await Batch.findById(batchId).select("trainers").lean();
        if (!batch) {
            return res.status(404).json({ message: "Batch not found" });
        }

        if (!canManageBatch(req, batch)) {
            return denyAccess(res, "You do not have access to this batch");
        }

        // Build query
        const query = { batch: batchId };

        // Add date filters if provided
        if (startDate || endDate) {
            query.date = {};
            if (startDate) query.date.$gte = new Date(startDate);
            if (endDate) query.date.$lte = new Date(endDate);
        }

        const sessions = await ClassSession.find(query)
            .populate("batch", "name classTiming")
            .populate("trainer", "name email")
            .populate("attendance.student", "name email")
            .sort({ date: -1 })
            .lean();

        // Add duration to each session
        const sessionsWithDuration = sessions.map((session) => {
            let duration = null;
            if (session.endTime) {
                const durationMinutes = Math.floor(
                    (new Date(session.endTime) - new Date(session.startTime)) / 1000 / 60
                );
                duration = `${durationMinutes} minutes`;
            }

            const presentCount = session.attendance.filter((a) => a.status === "Present").length;
            const absentCount = session.attendance.filter((a) => a.status === "Absent").length;
            const lateCount = session.attendance.filter((a) => a.status === "Late").length;

            return {
                ...session,
                duration,
                attendanceSummary: {
                    present: presentCount,
                    absent: absentCount,
                    late: lateCount,
                    total: session.attendance.length,
                },
                ...meetSessionEnrichment(session),
            };
        });

        res.json({ sessions: sessionsWithDuration });
    } catch (error) {
        console.error("Get class sessions error:", error);
        res.status(500).json({ message: "Failed to fetch class sessions" });
    }
}

/**
 * @desc    Get attendance history for logged-in student
 * @route   GET /api/class-session/student/me
 * @access  Private (Student)
 */
export async function getStudentAttendance(req, res) {
    try {
        const studentId = req.user.id;

        // Find all batches the student is enrolled in
        const batches = await Batch.find({ students: studentId }).select("_id name").lean();
        const batchIds = batches.map((b) => b._id);

        // Find all sessions for these batches
        const sessions = await ClassSession.find({ batch: { $in: batchIds } })
            .populate("batch", "name")
            .populate("trainer", "name")
            .sort({ date: -1 })
            .lean();

        // Filter and format sessions for this student
        const attendanceHistory = [];
        let totalPresent = 0;
        let totalLate = 0;
        let totalAbsent = 0;

        sessions.forEach((session) => {
            const studentAttendance = session.attendance.find(
                (a) => String(a.student) === String(studentId)
            );

            if (studentAttendance) {
                let duration = null;
                if (session.endTime) {
                    const durationMinutes = Math.floor(
                        (new Date(session.endTime) - new Date(session.startTime)) / 1000 / 60
                    );
                    duration = `${durationMinutes} minutes`;
                }

                attendanceHistory.push({
                    sessionId: session._id,
                    date: session.date,
                    batchId: session.batch?._id || null,
                    batchName: session.batch?.name || "Batch",
                    trainerName: session.trainer?.name || "Trainer",
                    status: studentAttendance.status,
                    joinedAt: studentAttendance.joinedAt || null,
                    meetJoinedAt: studentAttendance.meetJoinedAt || null,
                    meetLeftAt: studentAttendance.meetLeftAt || null,
                    meetAttendedMinutes: studentAttendance.meetAttendedMinutes ?? null,
                    meetDurationMinutes: session.meetDurationMinutes ?? null,
                    duration,
                    notes: session.notes,
                });

                // Count statuses
                if (studentAttendance.status === "Present") totalPresent++;
                else if (studentAttendance.status === "Late") totalLate++;
                else totalAbsent++;
            }
        });

        const totalSessions = attendanceHistory.length;
        const attendancePercentage =
            totalSessions > 0 ? Math.round(((totalPresent + totalLate) / totalSessions) * 100) : 0;

        res.json({
            attendanceHistory,
            summary: {
                totalSessions,
                present: totalPresent,
                late: totalLate,
                absent: totalAbsent,
                attendancePercentage,
            },
        });
    } catch (error) {
        console.error("Get student attendance error:", error);
        res.status(500).json({ message: "Failed to fetch attendance" });
    }
}

/**
 * @desc    Get attendance report for a batch
 * @route   GET /api/class-session/batch/:batchId/report
 * @access  Private (Admin/Trainer)
 */
export async function getBatchAttendanceReport(req, res) {
    try {
        const { batchId } = req.params;

        // Get batch with students
        const batch = await Batch.findById(batchId).populate("students", "name email").lean();
        if (!batch) {
            return res.status(404).json({ message: "Batch not found" });
        }

        if (!canManageBatch(req, batch)) {
            return denyAccess(res, "You do not have access to this batch report");
        }

        // Get all sessions for this batch
        const sessions = await ClassSession.find({ batch: batchId }).lean();

        // Build report per student
        const studentReports = batch.students.map((student) => {
            let present = 0;
            let absent = 0;
            let late = 0;

            sessions.forEach((session) => {
                const attendance = session.attendance.find(
                    (a) => String(a.student) === String(student._id)
                );
                if (attendance) {
                    if (attendance.status === "Present") present++;
                    else if (attendance.status === "Late") late++;
                    else absent++;
                }
            });

            const totalSessions = sessions.length;
            const percentage =
                totalSessions > 0 ? Math.round(((present + late) / totalSessions) * 100) : 0;

            const meetMinutes = sessions.reduce((sum, session) => {
                const attendance = session.attendance.find(
                    (a) => String(a.student) === String(student._id)
                );
                return sum + (attendance?.meetAttendedMinutes || 0);
            }, 0);
            const sessionsWithMeet = sessions.filter((s) => s.meetReconcileStatus === "synced").length;

            return {
                studentId: student._id,
                studentName: student.name,
                studentEmail: student.email,
                present,
                late,
                absent,
                totalSessions,
                attendancePercentage: percentage,
                meetAttendedMinutesTotal: meetMinutes,
                meetSyncedSessions: sessionsWithMeet,
            };
        });

        const meetSyncedCount = sessions.filter((s) => s.meetReconcileStatus === "synced").length;
        const avgMeetDuration =
            meetSyncedCount > 0
                ? Math.round(
                      sessions
                          .filter((s) => s.meetReconcileStatus === "synced")
                          .reduce((sum, s) => sum + (s.meetDurationMinutes || 0), 0) / meetSyncedCount
                  )
                : null;

        res.json({
            batchName: batch.name,
            totalSessions: sessions.length,
            studentReports,
            meet: {
                syncedSessions: meetSyncedCount,
                averageMeetDurationMinutes: avgMeetDuration,
            },
        });
    } catch (error) {
        console.error("Get batch attendance report error:", error);
        res.status(500).json({ message: "Failed to generate attendance report" });
    }
}

/**
 * @desc    Trainer daily report for own batches
 * @route   GET /api/class-session/daily-report
 * @access  Private (Trainer)
 */
export async function getTrainerDailyReport(req, res) {
    try {
        const report = await buildDailyReport({
            date: req.query.date,
            trainerId: req.user.id,
        });
        res.json(report);
    } catch (error) {
        console.error("Trainer daily report error:", error);
        res.status(500).json({ message: "Failed to fetch daily report" });
    }
}

/**
 * @desc    Student daily attendance report
 * @route   GET /api/class-session/student/me/daily
 * @access  Private (Student)
 */
export async function getStudentDailyReport(req, res) {
    try {
        const report = await buildDailyReport({
            date: req.query.date,
            studentId: req.user.id,
        });
        res.json(report);
    } catch (error) {
        console.error("Student daily report error:", error);
        res.status(500).json({ message: "Failed to fetch daily report" });
    }
}
