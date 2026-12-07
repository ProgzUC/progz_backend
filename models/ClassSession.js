import mongoose from "mongoose";

const classSessionSchema = new mongoose.Schema(
    {
        batch: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Batch",
            required: true,
        },

        trainer: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
        },

        date: {
            type: Date,
            required: true,
            default: () => new Date(),
        },

        startTime: {
            type: Date,
            required: true,
        },

        endTime: {
            type: Date,
            default: null,
        },

        /** When the trainer clicked Join Class / started the session */
        trainerJoinedAt: {
            type: Date,
            default: null,
        },

        attendance: [
            {
                student: {
                    type: mongoose.Schema.Types.ObjectId,
                    ref: "User",
                    required: true,
                },
                status: {
                    type: String,
                    enum: ["Present", "Absent", "Late"],
                    default: "Absent",
                },
                /** When the student first joined via app (Google Meet open flow) */
                joinedAt: {
                    type: Date,
                    default: null,
                },
                /** Optional leave timestamp (portal or Meet reconcile) */
                leftAt: {
                    type: Date,
                    default: null,
                },
                /** Meet participant email matched for this student */
                meetEmail: { type: String, default: null },
                meetJoinedAt: { type: Date, default: null },
                meetLeftAt: { type: Date, default: null },
                meetAttendedMinutes: { type: Number, default: null },
            },
        ],

        /** Meet conferenceRecords resource name */
        conferenceRecordName: { type: String, default: null },
        meetActualStart: { type: Date, default: null },
        meetActualEnd: { type: Date, default: null },
        meetDurationMinutes: { type: Number, default: null },
        /** When Meet participant data was last pulled into this session */
        meetReconciledAt: { type: Date, default: null },
        meetReconcileStatus: {
            type: String,
            enum: ["pending", "synced", "no_conference", "skipped", "error"],
            default: "pending",
        },
        meetReconcileError: { type: String, default: null },
        /** Unmatched Meet participant emails (no Progz student) */
        meetUnmatchedEmails: { type: [String], default: [] },

        /** Meet recording metadata (file stays on Google Drive; we store links only) */
        meetRecordingName: { type: String, default: null },
        meetRecordingDriveFileId: { type: String, default: null },
        meetRecordingUrl: { type: String, default: null },
        meetRecordingState: { type: String, default: null },
        meetRecordingSyncedAt: { type: Date, default: null },

        /** Trainer accountability vs scheduled classTiming (minutes) */
        scheduledDurationMinutes: { type: Number, default: null },
        meetDurationShortfallMinutes: { type: Number, default: null },
        meetStartDelayMinutes: { type: Number, default: null },
        meetConductStatus: {
            type: String,
            enum: ["pending", "conducted", "short", "delayed", "extended", "not_conducted"],
            default: "pending",
        },

        notes: {
            type: String,
            default: "",
        },
    },
    { timestamps: true }
);

// Indexes for efficient queries
classSessionSchema.index({ batch: 1, date: -1 });
classSessionSchema.index({ trainer: 1, date: -1 });

export default mongoose.model("ClassSession", classSessionSchema);
