// server/models/Course.js
import mongoose from "mongoose";

const sectionSchema = new mongoose.Schema({
  sectionName: { type: String, required: true, trim: true },
  lessonType: { type: String, enum: ['Theory', 'Coding Practice'], default: 'Theory' },
  learningMaterialNotes: String,
  learningMaterialFile: [{
    url: String,
    publicId: String,
    fileType: String,
    originalName: String
  }],
  codeChallengeInstructions: String,
  codeChallengeFile: [{
    url: String,
    publicId: String,
    fileType: String,
    originalName: String
  }],
  videoReferences: [String],
});

const enrollmentSchema = new mongoose.Schema({
  student: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true,
    index: true, // fast lookups by student
  },
  enrolledDate: { type: Date, default: Date.now },
  batchId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Batch",
    default: null,
  },
  courseCompleted: { type: Boolean, default: false },
});

const moduleSchema = new mongoose.Schema({
  title: { type: String, required: true, trim: true },
  /** Module-level video links (YouTube / Drive), separate from section videos */
  videoReferences: [String],
  sections: [sectionSchema],
});

const courseSchema = new mongoose.Schema(
  {
    courseName: { type: String, required: true, trim: true },
    courseId: { type: String, unique: true, required: true },
    thumbnail: {
      url: String,
      publicId: String
    },
    instructor: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true,
      },
    ],
    courseDescription: String,
    courseDuration: {
      type: Number,
      required: true,
    },
    courseDurationMonths: {
      type: Number,
      min: 1,
    },
    modules: [moduleSchema],
    enrolledStudents: [enrollmentSchema],
  },
  {
    timestamps: true,
  }
);

// Index for trainer dashboards & course listing
courseSchema.index({ instructor: 1 });

const Course = mongoose.model("Course", courseSchema);
export default Course;


 