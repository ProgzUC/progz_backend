import Assignment from "../models/Assignment.js";
import Submission from "../models/Submission.js";
import Batch from "../models/Batch.js";
import { sendError } from "../utils/apiError.js";
import { dispatch, NOTIFICATION_TYPES } from "../services/notificationService.js";

const toId = (value) => String(value?._id || value || "");

const trainerOwnsBatch = (batch, trainerId) => {
  if (!batch) return false;
  return (batch.trainers || []).some(
    (entry) => toId(entry.trainer) === String(trainerId)
  );
};

const startOfDayIST = (date = new Date()) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  // Approximate IST day bounds in UTC for comparisons
  const y = Number(get("year"));
  const m = Number(get("month")) - 1;
  const d = Number(get("day"));
  // IST = UTC+5:30 → local midnight IST = previous day 18:30 UTC
  return new Date(Date.UTC(y, m, d, -5, -30, 0, 0));
};

const endOfDayIST = (date = new Date()) => {
  const start = startOfDayIST(date);
  return new Date(start.getTime() + 24 * 60 * 60 * 1000 - 1);
};

const dateKeyIST = (date = new Date()) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);

const computeStudentStatus = (assignment, submission) => {
  if (submission) {
    if (submission.status === "needs_changes") return "needs_changes";
    if (submission.status === "reviewed") return "reviewed";
    return "submitted";
  }
  const due = new Date(assignment.dueAt);
  const now = new Date();
  if (due < startOfDayIST(now)) return "overdue";
  if (dateKeyIST(due) === dateKeyIST(now)) return "today";
  return "pending";
};

const normalizeLinks = (links) => {
  if (!Array.isArray(links)) return [];
  return links
    .map((link) => String(link || "").trim())
    .filter(Boolean)
    .slice(0, 10);
};

const normalizeFiles = (files) => {
  if (!Array.isArray(files)) return [];
  return files
    .filter((f) => f && f.url)
    .map((f) => ({
      url: String(f.url),
      publicId: String(f.publicId || ""),
      fileType: String(f.fileType || ""),
      originalName: String(f.originalName || ""),
    }))
    .slice(0, 10);
};

export const createAssignment = async (req, res) => {
  try {
    const {
      title,
      description = "",
      batchId,
      courseId = null,
      dueAt,
      referenceLinks = [],
      attachments = [],
      studentIds = null,
    } = req.body || {};

    if (!title?.trim()) return sendError(res, 400, "Title is required");
    if (!batchId) return sendError(res, 400, "Batch is required");
    if (!dueAt) return sendError(res, 400, "Due date is required");

    const due = new Date(dueAt);
    if (Number.isNaN(due.getTime())) return sendError(res, 400, "Invalid due date");

    const batch = await Batch.findById(batchId).select("name students trainers course courses");
    if (!batch) return sendError(res, 404, "Batch not found");
    if (req.user.role !== "admin" && !trainerOwnsBatch(batch, req.user.id)) {
      return sendError(res, 403, "You are not assigned to this batch");
    }

    const batchStudentIds = (batch.students || []).map(toId);
    let assignees = batchStudentIds;
    if (Array.isArray(studentIds) && studentIds.length > 0) {
      const selected = studentIds.map(toId);
      assignees = selected.filter((id) => batchStudentIds.includes(id));
      if (!assignees.length) {
        return sendError(res, 400, "Select at least one student from this batch");
      }
    }
    if (!assignees.length) {
      return sendError(res, 400, "This batch has no students to assign");
    }

    const assignment = await Assignment.create({
      title: title.trim(),
      description: String(description || "").trim(),
      batch: batch._id,
      course: courseId || batch.course || null,
      createdBy: req.user.id,
      dueAt: due,
      referenceLinks: normalizeLinks(referenceLinks),
      attachments: normalizeFiles(attachments),
      assigneeIds: assignees,
      status: "published",
      publishedAt: new Date(),
    });

    await dispatch({
      userIds: assignees,
      type: NOTIFICATION_TYPES.ASSIGNMENT_ASSIGNED,
      title: `New task: ${assignment.title}`,
      body: `Due ${due.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} · ${batch.name}`,
      link: `/student-dashboard/tasks/${assignment._id}`,
      channels: ["in_app"],
      metadata: { assignmentId: String(assignment._id), batchId: String(batch._id) },
      dedupKey: `assignment_assigned:${assignment._id}`,
    });

    const populated = await Assignment.findById(assignment._id)
      .populate("batch", "name")
      .populate("createdBy", "name email")
      .lean();

    res.status(201).json(populated);
  } catch (err) {
    console.error("createAssignment error", err);
    sendError(res, 500, "Failed to create assignment");
  }
};

export const listTrainerAssignments = async (req, res) => {
  try {
    const { batchId } = req.query;
    const filter = { createdBy: req.user.id };
    if (batchId) filter.batch = batchId;

    const assignments = await Assignment.find(filter)
      .populate("batch", "name")
      .sort({ createdAt: -1 })
      .lean();

    const ids = assignments.map((a) => a._id);
    const submissions = await Submission.find({ assignment: { $in: ids } })
      .select("assignment status student")
      .lean();

    const byAssignment = new Map();
    submissions.forEach((sub) => {
      const key = toId(sub.assignment);
      if (!byAssignment.has(key)) {
        byAssignment.set(key, { submitted: 0, needs_changes: 0, reviewed: 0, total: 0 });
      }
      const row = byAssignment.get(key);
      row.total += 1;
      if (sub.status === "needs_changes") row.needs_changes += 1;
      else if (sub.status === "reviewed") row.reviewed += 1;
      else row.submitted += 1;
    });

    const rows = assignments.map((assignment) => {
      const stats = byAssignment.get(toId(assignment._id)) || {
        submitted: 0,
        needs_changes: 0,
        reviewed: 0,
        total: 0,
      };
      const assigned = (assignment.assigneeIds || []).length;
      const pending = Math.max(0, assigned - stats.total);
      const overdue =
        new Date(assignment.dueAt) < new Date()
          ? pending
          : 0;
      return {
        ...assignment,
        stats: {
          assigned,
          submitted: stats.submitted + stats.reviewed + stats.needs_changes,
          pending,
          overdue,
          reviewed: stats.reviewed,
          needsChanges: stats.needs_changes,
        },
      };
    });

    res.json(rows);
  } catch (err) {
    console.error("listTrainerAssignments error", err);
    sendError(res, 500, "Failed to load assignments");
  }
};

export const getAssignmentDetail = async (req, res) => {
  try {
    const assignment = await Assignment.findById(req.params.id)
      .populate("batch", "name students")
      .populate("createdBy", "name email")
      .populate("assigneeIds", "name email phone")
      .lean();

    if (!assignment) return sendError(res, 404, "Assignment not found");

    const role = req.user.role;
    const isTrainer = role === "trainer" || role === "admin";
    const isAssignee = (assignment.assigneeIds || []).some(
      (s) => toId(s) === String(req.user.id)
    );
    const isOwner = toId(assignment.createdBy) === String(req.user.id);

    if (isTrainer && !isOwner && role !== "admin") {
      const batch = await Batch.findById(assignment.batch?._id || assignment.batch)
        .select("trainers")
        .lean();
      if (!trainerOwnsBatch(batch, req.user.id)) {
        return sendError(res, 403, "Access denied");
      }
    } else if (!isTrainer && !isAssignee) {
      return sendError(res, 403, "Access denied");
    }

    const submissions = await Submission.find({ assignment: assignment._id })
      .populate("student", "name email phone")
      .sort({ submittedAt: -1 })
      .lean();

    if (!isTrainer) {
      const mine = submissions.find((s) => toId(s.student) === String(req.user.id)) || null;
      return res.json({
        ...assignment,
        myStatus: computeStudentStatus(assignment, mine),
        mySubmission: mine,
      });
    }

    const submissionByStudent = new Map(
      submissions.map((s) => [toId(s.student), s])
    );

    const roster = (assignment.assigneeIds || []).map((student) => {
      const sub = submissionByStudent.get(toId(student));
      return {
        student,
        status: computeStudentStatus(assignment, sub),
        submission: sub || null,
      };
    });

    res.json({
      ...assignment,
      roster,
      submissions,
    });
  } catch (err) {
    console.error("getAssignmentDetail error", err);
    sendError(res, 500, "Failed to load assignment");
  }
};

export const listStudentAssignments = async (req, res) => {
  try {
    const assignments = await Assignment.find({
      status: "published",
      assigneeIds: req.user.id,
    })
      .populate("batch", "name")
      .populate("createdBy", "name email")
      .sort({ dueAt: 1 })
      .lean();

    const ids = assignments.map((a) => a._id);
    const submissions = await Submission.find({
      assignment: { $in: ids },
      student: req.user.id,
    }).lean();
    const byAssignment = new Map(submissions.map((s) => [toId(s.assignment), s]));

    const rows = assignments.map((assignment) => {
      const submission = byAssignment.get(toId(assignment._id)) || null;
      return {
        ...assignment,
        statusLabel: computeStudentStatus(assignment, submission),
        mySubmission: submission,
      };
    });

    const buckets = {
      today: rows.filter((r) => r.statusLabel === "today"),
      pending: rows.filter((r) => r.statusLabel === "pending"),
      submitted: rows.filter((r) =>
        ["submitted", "late", "reviewed", "needs_changes"].includes(r.statusLabel)
      ),
      overdue: rows.filter((r) => r.statusLabel === "overdue"),
      needsChanges: rows.filter((r) => r.statusLabel === "needs_changes"),
    };

    res.json({ items: rows, buckets });
  } catch (err) {
    console.error("listStudentAssignments error", err);
    sendError(res, 500, "Failed to load your tasks");
  }
};

export const submitAssignment = async (req, res) => {
  try {
    const assignment = await Assignment.findById(req.params.id);
    if (!assignment || assignment.status !== "published") {
      return sendError(res, 404, "Assignment not found");
    }

    const isAssignee = (assignment.assigneeIds || []).some(
      (id) => toId(id) === String(req.user.id)
    );
    if (!isAssignee) return sendError(res, 403, "You are not assigned this task");

    const {
      files = [],
      githubUrl = "",
      liveUrl = "",
      comments = "",
    } = req.body || {};

    const normalizedFiles = normalizeFiles(files);
    if (!normalizedFiles.length && !String(githubUrl).trim() && !String(liveUrl).trim()) {
      return sendError(res, 400, "Upload a file or add a GitHub / live URL");
    }

    const late = new Date() > new Date(assignment.dueAt);
    const existing = await Submission.findOne({
      assignment: assignment._id,
      student: req.user.id,
    });

    if (existing && existing.status === "reviewed") {
      return sendError(res, 400, "This submission was already reviewed");
    }

    const payload = {
      files: normalizedFiles,
      githubUrl: String(githubUrl || "").trim(),
      liveUrl: String(liveUrl || "").trim(),
      comments: String(comments || "").trim(),
      submittedAt: new Date(),
      status: late ? "late" : "submitted",
      feedback: "",
      reviewedAt: null,
      reviewedBy: null,
    };

    let submission;
    if (existing) {
      Object.assign(existing, payload);
      submission = await existing.save();
    } else {
      submission = await Submission.create({
        assignment: assignment._id,
        student: req.user.id,
        ...payload,
      });
    }

    res.json(submission);
  } catch (err) {
    console.error("submitAssignment error", err);
    sendError(res, 500, "Failed to submit task");
  }
};

export const reviewSubmission = async (req, res) => {
  try {
    const { feedback = "", status = "reviewed" } = req.body || {};
    if (!["reviewed", "needs_changes"].includes(status)) {
      return sendError(res, 400, "Status must be reviewed or needs_changes");
    }

    const assignment = await Assignment.findById(req.params.id);
    if (!assignment) return sendError(res, 404, "Assignment not found");
    if (toId(assignment.createdBy) !== String(req.user.id) && req.user.role !== "admin") {
      return sendError(res, 403, "Access denied");
    }

    const submission = await Submission.findOne({
      assignment: assignment._id,
      student: req.params.studentId,
    });
    if (!submission) return sendError(res, 404, "Submission not found");

    submission.feedback = String(feedback || "").trim();
    submission.status = status;
    submission.reviewedAt = new Date();
    submission.reviewedBy = req.user.id;
    await submission.save();

    await dispatch({
      userIds: [req.params.studentId],
      type: NOTIFICATION_TYPES.ASSIGNMENT_ASSIGNED,
      title:
        status === "needs_changes"
          ? `Changes requested: ${assignment.title}`
          : `Feedback on: ${assignment.title}`,
      body:
        status === "needs_changes"
          ? "Your trainer asked for changes. Please resubmit."
          : String(feedback || "Your submission was reviewed.").slice(0, 240),
      link: `/student-dashboard/tasks/${assignment._id}`,
      channels: ["in_app"],
      metadata: { assignmentId: String(assignment._id) },
      dedupKey: `assignment_review:${assignment._id}:${req.params.studentId}:${Date.now()}`,
    });

    res.json(submission);
  } catch (err) {
    console.error("reviewSubmission error", err);
    sendError(res, 500, "Failed to save feedback");
  }
};
