import Batch from "../models/Batch.js";
import Course from "../models/Course.js";
import User from "../models/User.js";
import bcrypt from "bcryptjs";
import {
  getNextClassDate,
  isSessionCurrentlyLive,
} from "../utils/getNextClassDate.js";
import ClassSession from "../models/ClassSession.js";
import { validatePassword } from "../utils/passwordValidation.js";
import { revokeRefreshToken } from "../utils/refreshTokenStore.js";
import { clearAuthCookies } from "../utils/cookieAuth.js";
import { canManageBatch, denyAccess } from "../utils/authorizationHelpers.js";
import {
  findSectionProgressIndex,
  matchesSectionProgress,
} from "../utils/batchCourses.js";
import {
  isValidVideoUrl,
  normalizeVideoUrlForStorage,
} from "../utils/videoUrl.js";

export const trainerBootstrap = async (req, res) => {
  try {
    const trainerId = req.user.id;

    const trainer = await User.findById(trainerId)
      .select("name email")
      .lean();
    const batches = await Batch.find({ "trainers.trainer": trainerId })
      .populate("course", "courseName courseDuration modules")
      .populate("courses", "courseName")
      .lean();

    const batchIds = batches.map((b) => b._id);
    const openSessions = batchIds.length
      ? await ClassSession.find({
          batch: { $in: batchIds },
          endTime: null,
        })
          .sort({ startTime: -1 })
          .lean()
      : [];
    const liveByBatch = new Map();
    const istDayKey = (value) => {
      try {
        return new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Kolkata",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(value instanceof Date ? value : new Date(value));
      } catch {
        return null;
      }
    };
    const todayKey = istDayKey(new Date());
    for (const session of openSessions) {
      const key = String(session.batch);
      if (liveByBatch.has(key)) continue;
      const batch = batches.find((b) => String(b._id) === key);
      if (!isSessionCurrentlyLive(session, batch?.classTiming)) continue;
      // Session day must be today — never keep Saturday open session as "live" for Sunday nextClassAt
      const sessionDay = session.startTime ? istDayKey(session.startTime) : null;
      if (sessionDay && todayKey && sessionDay !== todayKey) continue;
      liveByBatch.set(key, session);
    }

    let totalStudents = 0;
    let activeBatches = [];
    let completedBatches = [];
    let upcomingClasses = [];

    batches.forEach(batch => {
      totalStudents += batch.students?.length || 0;

      // Prefer primary course; fall back to first entry in courses[] for multi-course batches
      const course =
        batch.course && (batch.course.modules || batch.course.courseName)
          ? batch.course
          : (batch.courses || []).find((c) => c && (c.modules || c.courseName)) ||
            null;
      if (!course) {
        console.warn("Course not populated for batch:", batch._id);
        return;
      }

      const modules = course.modules || [];
      const primaryName = course.courseName;
      const courseNameList = [
        primaryName,
        ...(batch.courses || [])
          .map((c) => c?.courseName)
          .filter((n) => n && n !== primaryName),
      ].filter(Boolean);
      const courseNamesLabel = courseNameList.join(", ") || "Untitled course";

      const totalSections = modules.reduce(
        (acc, m) => acc + (m.sections?.length || 0),
        0
      );

      const completedSections =
        batch.sectionProgress?.filter(s => s.isCompleted).length || 0;

      const completionPercentage =
        totalSections === 0
          ? 0
          : Math.round((completedSections / totalSections) * 100);

      // Show assigned work that is running or about to start (create often saved as upcoming)
      if (batch.status === "active" || batch.status === "upcoming") {
        // compose human-friendly timing string from classTiming object
        const timingStr = batch.classTiming
          ? `${batch.classTiming.startTime} - ${batch.classTiming.endTime} ${batch.classTiming.timezone || ""}`.trim()
          : null;

        // get trainer-specific assignment data (assignedModules, isCurrent)
        const trainerAssign = batch.trainers?.find(t => String(t.trainer) === String(trainerId)) || null;

        const nextClassDate = getNextClassDate(batch.daysOfWeek, batch.classTiming);
        const liveSession = liveByBatch.get(String(batch._id)) || null;
        const nextIsToday =
          Boolean(nextClassDate) && istDayKey(nextClassDate) === todayKey;
        // Only "live" when next scheduled class is today — blocks Saturday→Sunday false LIVE
        const isLiveSession = Boolean(liveSession && nextIsToday);

        activeBatches.push({
          batchId: batch._id,
          batchName: batch.name,
          courseName: courseNamesLabel,
          duration: course.courseDuration,
          studentsCount: batch.students?.length || 0,
          timing: timingStr,
          classTiming: batch.classTiming || null,
          daysOfWeek: batch.daysOfWeek || [],
          nextClassAt: nextClassDate ? nextClassDate.toISOString() : null,
          isLiveSession,
          startDate: batch.startDate,
          endDate: batch.endDate,
          status: batch.status,
          meetLink: batch.meetLink,
          completionPercentage,
          trainerAssignment: trainerAssign
            ? {
              assignedModules: trainerAssign.assignedModules || [],
              isCurrent: !!trainerAssign.isCurrent,
              fromDate: trainerAssign.fromDate || null,
              toDate: trainerAssign.toDate || null,
            }
            : null,
        });

        if (nextClassDate || isLiveSession) {
          upcomingClasses.push({
            batchId: batch._id,
            batchName: batch.name,
            courseName: courseNamesLabel,
            timing: timingStr,
            meetLink: batch.meetLink,
            classTiming: batch.classTiming || null,
            daysOfWeek: batch.daysOfWeek || [],
            // Always schedule clock — never session.startTime (avoids UTC wall-clock bugs)
            nextClassAt: nextClassDate ? nextClassDate.toISOString() : null,
            isLiveSession,
            liveSessionId: isLiveSession ? liveSession?._id || null : null,
            liveSessionStartedAt:
              isLiveSession && liveSession?.startTime
                ? new Date(liveSession.startTime).toISOString()
                : null,
          });
        }
      }

      if (batch.status === "completed") {
        completedBatches.push({
          batchId: batch._id,
          batchName: batch.name,
          courseName: courseNamesLabel,
          startDate: batch.startDate,
          endDate: batch.endDate,
          status: batch.status
        });
      }
    });


    // Soonest nextClassAt first; among ties, prefer a session that is truly live today
    upcomingClasses.sort((a, b) => {
      const aNext = a.nextClassAt ? new Date(a.nextClassAt).getTime() : Number.POSITIVE_INFINITY;
      const bNext = b.nextClassAt ? new Date(b.nextClassAt).getTime() : Number.POSITIVE_INFINITY;
      if (aNext !== bNext) return aNext - bNext;
      if (a.isLiveSession !== b.isLiveSession) return a.isLiveSession ? -1 : 1;
      return 0;
    });

    upcomingClasses = upcomingClasses.slice(0, 5);
    const nextClass = upcomingClasses[0] || null;

    res.json({
      trainer: {
        id: req.user.id,
        name: trainer.name,
        email: trainer.email
      },
      stats: {
        totalStudents,
        activeBatches: activeBatches.length,
        completedBatches: completedBatches.length
      },
      activeBatches,
      completedBatches,
      upcomingClasses,
      nextClass,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Trainer bootstrap failed" });
  }
};

export const getTrainerBatchDetails = async (req, res) => {
  try {
    const { batchId } = req.params;
    const trainerId = req.user.id;

    const batch = await Batch.findOne({
      _id: batchId,
      "trainers.trainer": trainerId,
    })
      .populate("course", "courseName modules")
      .populate("courses", "courseName modules")
      .populate("students", "name email phone education")
      .lean();

    if (!batch) {
      return res.status(404).json({ message: "Batch not found" });
    }

    const timingStr = batch.classTiming
      ? `${batch.classTiming.startTime} - ${batch.classTiming.endTime} ${batch.classTiming.timezone || ""}`.trim()
      : null;

    const trainerAssign = batch.trainers?.find(t => String(t.trainer) === String(trainerId)) || null;

    // Build multi-course curriculum list (primary first, then others)
    const courseMap = new Map();
    if (batch.course?._id) {
      courseMap.set(String(batch.course._id), batch.course);
    }
    (batch.courses || []).forEach((c) => {
      if (c?._id) courseMap.set(String(c._id), c);
    });

    const curricula = [...courseMap.values()].map((c) => ({
      courseId: c._id,
      courseName: c.courseName,
      modules: c.modules || [],
    }));

    const courseNameList = curricula.map((c) => c.courseName).filter(Boolean);

    res.json({
      batchId: batch._id,
      batchName: batch.name,
      courseName: courseNameList.join(", "),
      primaryCourseId: batch.course?._id || null,
      classTiming: batch.classTiming,
      timing: timingStr,
      startDate: batch.startDate,
      students: batch.students,
      // Keep legacy flat curriculum for primary course
      curriculum: batch.course?.modules || curricula[0]?.modules || [],
      curricula,
      sectionProgress: batch.sectionProgress,
      meetLink: batch.meetLink,
      daysOfWeek: batch.daysOfWeek,
      status: batch.status,
      trainerAssignment: trainerAssign
        ? {
          assignedModules: trainerAssign.assignedModules || [],
          isCurrent: !!trainerAssign.isCurrent,
          fromDate: trainerAssign.fromDate || null,
          toDate: trainerAssign.toDate || null,
        }
        : null,
    });
  } catch (err) {
    res.status(500).json({ message: "Batch details error" });
  }
};

export const getTrainerCourses = async (req, res) => {
  try {
    const trainerId = req.user.id;

    // Find all courses where this trainer is an instructor
    const courses = await Course.find({
      instructor: trainerId,
    })
      .select("courseName courseDescription modules enrolledStudents thumbnail")
      .lean();

    if (!courses.length) {
      return res.json([]);
    }

    const courseIds = courses.map((c) => c._id);

    // Fetch batches for these courses to get "real-time" unique student enrollment
    const batches = await Batch.find({
      $or: [
        { course: { $in: courseIds } },
        { courses: { $in: courseIds } },
      ],
    })
      .select("course courses students")
      .lean();

    // Map courseId to unique students across all its batches
    const studentMap = {};
    batches.forEach((b) => {
      const linkedCourseIds = [
        b.course,
        ...(Array.isArray(b.courses) ? b.courses : []),
      ]
        .filter(Boolean)
        .map((c) => c.toString());

      linkedCourseIds.forEach((cid) => {
        if (!studentMap[cid]) studentMap[cid] = new Set();
        (b.students || []).forEach((sid) => studentMap[cid].add(sid.toString()));
      });
    });

    const response = courses.map((c) => {
      const courseIdStr = c._id.toString();
      // Use set size if available, otherwise fallback to enrolledStudents.length or 0
      const batchStudentCount = studentMap[courseIdStr]?.size || 0;
      const staticEnrolledCount = c.enrolledStudents?.length || 0;

      return {
        courseId: c._id,
        courseName: c.courseName,
        courseDescription: c.courseDescription || "",
        thumbnail: c.thumbnail,
        totalStudents: Math.max(batchStudentCount, staticEnrolledCount),
        totalSections: c.modules.reduce((acc, m) => acc + (m.sections?.length || 0), 0),
      };
    });

    res.json(response);
  } catch (err) {
    console.error("getTrainerCourses error:", err);
    res.status(500).json({ message: "Failed to fetch trainer courses" });
  }
};

export const getTrainerprofile = async (req, res) => {
  const trainerId = req.user.id;

  const trainer = await User.findById(trainerId).select("-password").lean();
  res.json(trainer);
};

export const updateTrainerprofile = async (req, res) => {
  try {
    const trainerId = req.user.id;
    const input = { ...(req.body || {}) };
    const currentPassword = input.currentPassword;
    const isPasswordUpdateRequested =
      (input.newPassword != null && String(input.newPassword).trim() !== "") ||
      (input.password != null && String(input.password).trim() !== "");

    // Frontend edit forms often send newPassword instead of password
    if (input.newPassword != null && input.password == null) {
      input.password = input.newPassword;
    }
    delete input.newPassword;
    delete input.currentPassword;
    delete input.confirmPassword;

    // Protected fields that should not be updatable by the trainer themself
    const protectedFields = new Set([
      "_id",
      "email",
      "role",
      "enrolledCourses",
      "refreshTokenHash",
      "refreshTokenExpires",
      "resetPasswordToken",
      "resetPasswordExpires",
      "createdAt",
      "updatedAt",
      "__v",
    ]);

    // Build allowed fields dynamically from schema to avoid drifting
    const schemaKeys = Object.keys(User.schema.paths || {});
    const allowedFields = schemaKeys.filter(k => !protectedFields.has(k));

    const updates = {};
    for (const key of allowedFields) {
      if (Object.prototype.hasOwnProperty.call(input, key)) {
        updates[key] = input[key];
      }
    }

    // If password is being updated, hash it
    if (updates.password) {
      if (!currentPassword) {
        return res.status(400).json({
          message: "Current password is required to set a new password",
        });
      }

      const passwordCheck = validatePassword(updates.password);
      if (!passwordCheck.ok) {
        return res.status(400).json({ message: passwordCheck.message });
      }

      const trainerUser = await User.findById(trainerId).select("password");
      if (!trainerUser) {
        return res.status(404).json({ message: "Trainer not found" });
      }

      const isMatch = await bcrypt.compare(currentPassword, trainerUser.password);
      if (!isMatch) {
        return res.status(401).json({ message: "Current password is incorrect" });
      }

      const salt = await bcrypt.genSalt(10);
      updates.password = await bcrypt.hash(updates.password, salt);
      await revokeRefreshToken(trainerId);
      clearAuthCookies(res);
    }

    // If nothing to update, return current profile
    if (Object.keys(updates).length === 0) {
      const current = await User.findById(trainerId).select("-password").lean();
      return res.json(current);
    }

    const trainer = await User.findOneAndUpdate(
      { _id: trainerId },
      { $set: updates },
      { new: true, runValidators: true, context: "query" }
    )
      .select("-password")
      .lean();

    res.json({
      ...trainer,
      ...(isPasswordUpdateRequested
        ? {
            message: "Password updated successfully. Please log in again.",
            reauthRequired: true,
          }
        : {}),
    });
  } catch (err) {
    console.error("updateTrainerprofile error:", err);
    res.status(500).json({ message: "Update failed" });
  }
};

export const toggleSectionCompletion = async (req, res) => {
  try {
    let { batchId, moduleIndex, sectionIndex, courseId } = req.body;
    const trainerId = req.user.id;

    if (!batchId) return res.status(400).json({ message: "batchId required" });
    moduleIndex = moduleIndex !== undefined ? parseInt(moduleIndex, 10) : undefined;
    sectionIndex = sectionIndex !== undefined ? parseInt(sectionIndex, 10) : undefined;

    if (moduleIndex === undefined || Number.isNaN(moduleIndex) || sectionIndex === undefined || Number.isNaN(sectionIndex)) {
      return res.status(400).json({ message: "moduleIndex and sectionIndex must be valid integers" });
    }

    const batch = await Batch.findById(batchId);
    if (!batch) return res.status(404).json({ message: "Batch not found" });

    if (!canManageBatch(req, batch)) {
      return denyAccess(res, "You do not have permission to update section progress for this batch");
    }

    const primaryCourseId = String(batch.course?._id || batch.course);
    const resolvedCourseId = courseId ? String(courseId) : primaryCourseId;
    const matchOpts = {
      courseId: resolvedCourseId,
      moduleIndex,
      sectionIndex,
      primaryCourseId,
    };

    const progressIndex = findSectionProgressIndex(batch.sectionProgress, matchOpts);

    if (progressIndex > -1) {
      const currentStatus = !!batch.sectionProgress[progressIndex].isCompleted;
      batch.sectionProgress[progressIndex].isCompleted = !currentStatus;
      if (!batch.sectionProgress[progressIndex].courseId) {
        batch.sectionProgress[progressIndex].courseId = resolvedCourseId;
      }

      if (!currentStatus) {
        batch.sectionProgress[progressIndex].completedBy = trainerId;
        batch.sectionProgress[progressIndex].completionTime = new Date();
      } else {
        batch.sectionProgress[progressIndex].completedBy = undefined;
        batch.sectionProgress[progressIndex].completionTime = undefined;
      }
    } else {
      batch.sectionProgress.push({
        courseId: resolvedCourseId,
        moduleIndex,
        sectionIndex,
        isCompleted: true,
        completedBy: trainerId,
        completionTime: new Date(),
      });
    }

    await batch.save();

    const updatedEntry = batch.sectionProgress.find((p) =>
      matchesSectionProgress(p, matchOpts)
    );

    res.json({ msg: "Section progress updated", sectionProgress: updatedEntry, batchId: batch._id });
  } catch (err) {
    console.error("Toggle error:", err);
    res.status(500).json({ message: "Toggle failed" });
  }
};

/**
 * @desc    Mark a curriculum topic complete / incomplete during live class
 * @route   POST /api/trainer/trainer-topic-progress
 * @access  Private (Trainer)
 */
export const updateTopicProgress = async (req, res) => {
  try {
    let { batchId, moduleIndex, sectionIndex, courseId, topicStatus, topicComment } = req.body;
    const trainerId = req.user.id;

    if (!batchId) return res.status(400).json({ message: "batchId required" });

    const allowed = ["pending", "completed", "incomplete"];
    if (!allowed.includes(topicStatus)) {
      return res.status(400).json({ message: "topicStatus must be pending, completed, or incomplete" });
    }

    const comment = typeof topicComment === "string" ? topicComment.trim() : "";
    if (topicStatus === "incomplete" && !comment) {
      return res.status(400).json({ message: "Comment is required when marking a topic incomplete" });
    }

    moduleIndex = moduleIndex !== undefined ? parseInt(moduleIndex, 10) : undefined;
    sectionIndex = sectionIndex !== undefined ? parseInt(sectionIndex, 10) : undefined;

    if (moduleIndex === undefined || Number.isNaN(moduleIndex) || sectionIndex === undefined || Number.isNaN(sectionIndex)) {
      return res.status(400).json({ message: "moduleIndex and sectionIndex must be valid integers" });
    }

    const batch = await Batch.findById(batchId);
    if (!batch) return res.status(404).json({ message: "Batch not found" });

    if (!canManageBatch(req, batch)) {
      return denyAccess(res, "You do not have permission to update topic progress for this batch");
    }

    const primaryCourseId = String(batch.course?._id || batch.course);
    const resolvedCourseId = courseId ? String(courseId) : primaryCourseId;
    const matchOpts = {
      courseId: resolvedCourseId,
      moduleIndex,
      sectionIndex,
      primaryCourseId,
    };

    const now = new Date();
    const progressIndex = findSectionProgressIndex(batch.sectionProgress, matchOpts);

    if (progressIndex > -1) {
      const entry = batch.sectionProgress[progressIndex];
      if (!entry.courseId) entry.courseId = resolvedCourseId;
      entry.topicStatus = topicStatus;
      entry.topicComment = topicStatus === "incomplete" ? comment : (topicStatus === "completed" ? "" : comment);
      entry.topicUpdatedAt = now;
      entry.topicUpdatedBy = trainerId;

      // Completing a topic also unlocks it for students
      if (topicStatus === "completed" && !entry.isCompleted) {
        entry.isCompleted = true;
        entry.completedBy = trainerId;
        entry.completionTime = now;
      }
    } else {
      batch.sectionProgress.push({
        courseId: resolvedCourseId,
        moduleIndex,
        sectionIndex,
        isCompleted: topicStatus === "completed",
        completedBy: topicStatus === "completed" ? trainerId : undefined,
        completionTime: topicStatus === "completed" ? now : undefined,
        topicStatus,
        topicComment: topicStatus === "incomplete" ? comment : "",
        topicUpdatedAt: now,
        topicUpdatedBy: trainerId,
      });
    }

    await batch.save();

    const updatedEntry = batch.sectionProgress.find((p) =>
      matchesSectionProgress(p, matchOpts)
    );

    res.json({ msg: "Topic progress updated", sectionProgress: updatedEntry, batchId: batch._id });
  } catch (err) {
    console.error("updateTopicProgress error:", err);
    res.status(500).json({ message: "Failed to update topic progress" });
  }
};

/**
 * Attach a YouTube / Drive recording URL to a module or topic (section).
 * Omit sectionIndex (or pass null) to add a module-level video.
 */
export const addTopicVideo = async (req, res) => {
  try {
    let { batchId, courseId, moduleIndex, sectionIndex, videoUrl } = req.body;

    if (!batchId) return res.status(400).json({ message: "batchId required" });
    if (!videoUrl || typeof videoUrl !== "string") {
      return res.status(400).json({ message: "videoUrl required" });
    }
    if (!isValidVideoUrl(videoUrl)) {
      return res.status(400).json({
        message: "Please provide a valid YouTube or Google Drive URL",
      });
    }

    moduleIndex = moduleIndex !== undefined ? parseInt(moduleIndex, 10) : NaN;
    const hasSection =
      sectionIndex !== undefined && sectionIndex !== null && sectionIndex !== "";
    sectionIndex = hasSection ? parseInt(sectionIndex, 10) : null;
    if (Number.isNaN(moduleIndex)) {
      return res.status(400).json({ message: "moduleIndex must be a valid integer" });
    }
    if (hasSection && Number.isNaN(sectionIndex)) {
      return res.status(400).json({ message: "sectionIndex must be a valid integer" });
    }

    const batch = await Batch.findById(batchId);
    if (!batch) return res.status(404).json({ message: "Batch not found" });

    if (!canManageBatch(req, batch)) {
      return denyAccess(res, "You do not have permission to add recordings for this batch");
    }

    const primaryCourseId = String(batch.course?._id || batch.course);
    const resolvedCourseId = courseId ? String(courseId) : primaryCourseId;

    const batchCourseIds = new Set(
      [batch.course, ...(batch.courses || [])]
        .filter(Boolean)
        .map((c) => String(c._id || c))
    );
    if (!batchCourseIds.has(resolvedCourseId)) {
      return res.status(400).json({ message: "Course is not part of this batch" });
    }

    const course = await Course.findById(resolvedCourseId);
    if (!course) return res.status(404).json({ message: "Course not found" });

    const mod = course.modules?.[moduleIndex];
    if (!mod) return res.status(404).json({ message: "Module not found" });

    const normalized = normalizeVideoUrlForStorage(videoUrl);
    const target = hasSection ? mod.sections?.[sectionIndex] : mod;
    if (!target) {
      return res.status(404).json({
        message: hasSection ? "Topic not found" : "Module not found",
      });
    }

    if (!Array.isArray(target.videoReferences)) target.videoReferences = [];

    const already = target.videoReferences.some(
      (existing) => String(existing).trim() === normalized
    );
    if (already) {
      return res.status(409).json({
        message: hasSection
          ? "This recording is already attached to the topic"
          : "This recording is already attached to the module",
      });
    }

    target.videoReferences.push(normalized);
    await course.save();

    res.json({
      msg: hasSection ? "Recording added to topic" : "Recording added to module",
      courseId: course._id,
      moduleIndex,
      sectionIndex: hasSection ? sectionIndex : null,
      videoUrl: normalized,
      videoReferences: target.videoReferences,
    });
  } catch (err) {
    console.error("addTopicVideo error:", err);
    res.status(500).json({ message: "Failed to add recording" });
  }
};

function normalizeMeetingCode(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return "";
  const fromUrl = s.match(/meet\.google\.com\/([a-z0-9-]+)/i);
  if (fromUrl) return fromUrl[1].toLowerCase();
  return s.replace(/\s+/g, "");
}

/**
 * Resolve batch + live session for Google Meet Add-on side panel.
 * Query: meetingCode | meetingUri | meetLink | batchId
 */
export const getMeetAddonContext = async (req, res) => {
  try {
    const trainerId = req.user.id;
    const batchIdHint = String(req.query.batchId || "").trim();
    const code = normalizeMeetingCode(
      req.query.meetingCode || req.query.meetingUri || req.query.meetLink || ""
    );

    let batch = null;

    if (batchIdHint) {
      batch = await Batch.findOne({
        _id: batchIdHint,
        "trainers.trainer": trainerId,
      })
        .populate("course", "courseName modules")
        .populate("courses", "courseName modules")
        .populate("students", "name email phone")
        .lean();
    }

    if (!batch && code) {
      const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      batch = await Batch.findOne({
        "trainers.trainer": trainerId,
        $or: [
          { meetingCode: new RegExp(`^${escaped}$`, "i") },
          { meetLink: new RegExp(escaped, "i") },
        ],
      })
        .populate("course", "courseName modules")
        .populate("courses", "courseName modules")
        .populate("students", "name email phone")
        .lean();
    }

    if (!batch) {
      return res.status(404).json({
        message: code
          ? "No batch linked to this Meet for your account"
          : "meetingCode or batchId required",
      });
    }

    const timingStr = batch.classTiming
      ? `${batch.classTiming.startTime} - ${batch.classTiming.endTime} ${batch.classTiming.timezone || ""}`.trim()
      : null;

    const trainerAssign =
      batch.trainers?.find((t) => String(t.trainer) === String(trainerId)) || null;

    const courseMap = new Map();
    if (batch.course?._id) courseMap.set(String(batch.course._id), batch.course);
    (batch.courses || []).forEach((c) => {
      if (c?._id) courseMap.set(String(c._id), c);
    });

    const curricula = [...courseMap.values()].map((c) => ({
      courseId: c._id,
      courseName: c.courseName,
      modules: c.modules || [],
    }));

    const session = await ClassSession.findOne({
      batch: batch._id,
      endTime: null,
    })
      .sort({ startTime: -1 })
      .populate("attendance.student", "name email")
      .lean();

    res.json({
      batchId: batch._id,
      batchName: batch.name,
      courseName: curricula.map((c) => c.courseName).filter(Boolean).join(", "),
      primaryCourseId: batch.course?._id || null,
      classTiming: batch.classTiming,
      timing: timingStr,
      startDate: batch.startDate,
      students: batch.students,
      curriculum: batch.course?.modules || curricula[0]?.modules || [],
      curricula,
      sectionProgress: batch.sectionProgress,
      meetLink: batch.meetLink,
      meetingCode: batch.meetingCode || code || null,
      daysOfWeek: batch.daysOfWeek,
      status: batch.status,
      trainerAssignment: trainerAssign
        ? {
            assignedModules: trainerAssign.assignedModules || [],
            isCurrent: !!trainerAssign.isCurrent,
            fromDate: trainerAssign.fromDate || null,
            toDate: trainerAssign.toDate || null,
          }
        : null,
      session: session || null,
    });
  } catch (err) {
    console.error("getMeetAddonContext error:", err);
    res.status(500).json({ message: "Meet add-on context error" });
  }
};
