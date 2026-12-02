import mongoose from "mongoose";

const fileSchema = new mongoose.Schema(
  {
    url: { type: String, required: true },
    publicId: { type: String, default: "" },
    fileType: { type: String, default: "" },
    originalName: { type: String, default: "" },
  },
  { _id: false }
);

const assignmentSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true },
    description: { type: String, default: "", trim: true },
    batch: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Batch",
      required: true,
      index: true,
    },
    course: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Course",
      default: null,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    dueAt: { type: Date, required: true, index: true },
    referenceLinks: [{ type: String, trim: true }],
    attachments: [fileSchema],
    /** Snapshot of students who should receive this task */
    assigneeIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
      },
    ],
    status: {
      type: String,
      enum: ["published", "closed"],
      default: "published",
      index: true,
    },
    publishedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

assignmentSchema.index({ createdBy: 1, createdAt: -1 });
assignmentSchema.index({ batch: 1, createdAt: -1 });
assignmentSchema.index({ assigneeIds: 1, dueAt: 1 });

export default mongoose.model("Assignment", assignmentSchema);
