// models/Batch.js
import mongoose from "mongoose";
const batchSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },

    // Primary course (first of courses[]) — kept for backward compatibility
    course: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Course",
      required: true,
    },

    // Multi-course support; course is always synced to courses[0]
    courses: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Course",
      },
    ],

    trainers: [
      {
        trainer: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
          required: true,
          index: true,
        },

        assignedModules: [
          {
            type: Number, // module index
          },
        ],

        fromDate: Date,
        toDate: Date,
        isCurrent: { type: Boolean, default: false },
      },
    ],

    students: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],

    classTiming: {
      startTime: { type: String, required: true }, // "10:00"
      endTime: { type: String, required: true },   // "12:00"
      timezone: { type: String, default: "Asia/Kolkata" },
    },

    // classTiming: { type: String, required: true },
    meetLink: String,

    /** Google Meet space resource name, e.g. spaces/xxx */
    meetSpaceName: { type: String, default: null },
    /** meet.google.com meeting code */
    meetingCode: { type: String, default: null },
    /** Workspace user that owns the space (delegated SA) */
    meetOrganizerEmail: { type: String, default: null },

    startDate: Date,
    endDate: Date,

    daysOfWeek: {
      type: [String],
      enum: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
    },

    status: {
      type: String,
      enum: ["upcoming", "active", "completed", "cancelled", "on-hold"],
      default: "upcoming",
      index: true,
    },

    sectionProgress: [
      {
        courseId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Course",
        },
        moduleIndex: Number,
        sectionIndex: Number,
        /** Student content unlock (legacy lock/unlock) */
        isCompleted: Boolean,
        completedBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
        },
        completionTime: Date,
        /** Trainer classroom teaching progress — continues next session */
        topicStatus: {
          type: String,
          enum: ["pending", "completed", "incomplete"],
          default: "pending",
        },
        topicComment: {
          type: String,
          default: "",
        },
        topicUpdatedAt: Date,
        topicUpdatedBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
        },
      },
    ],
  },
  { timestamps: true }
);
// indexes are already declared on fields (index: true). Avoid duplicate index definitions.

export default mongoose.model("Batch", batchSchema);
