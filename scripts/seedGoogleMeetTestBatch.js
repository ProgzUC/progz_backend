/**
 * Creates a Full Stack course + active batch with trainer modules and one student
 * for classroom / live-class popup testing (Google Meet link).
 *
 * Usage:
 *   GOOGLE_MEET_TEST_LINK=https://meet.google.com/abc-defg-hij node scripts/seedGoogleMeetTestBatch.js
 */
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import connectDB from "../config/db.js";
import User from "../models/User.js";
import Course from "../models/Course.js";
import Batch from "../models/Batch.js";

dotenv.config();

const TRAINER_EMAIL = process.env.MEET_TEST_TRAINER_EMAIL || "meet.trainer@progz.test";
const STUDENT_EMAIL = process.env.MEET_TEST_STUDENT_EMAIL || "meet.student@progz.test";
const PASSWORD = process.env.MEET_TEST_PASSWORD || "MeetTest@123";
const MEET_LINK = (process.env.GOOGLE_MEET_TEST_LINK || "").trim();

function pad(n) {
  return String(n).padStart(2, "0");
}

function liveTimingAroundNow() {
  const now = new Date(
    new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" })
  );
  const start = new Date(now.getTime() - 15 * 60 * 1000);
  const end = new Date(now.getTime() + 75 * 60 * 1000);
  return {
    startTime: `${pad(start.getHours())}:${pad(start.getMinutes())}`,
    endTime: `${pad(end.getHours())}:${pad(end.getMinutes())}`,
    timezone: "Asia/Kolkata",
  };
}

async function upsertUser({ name, email, role, phone }) {
  const hashed = await bcrypt.hash(PASSWORD, 10);
  let user = await User.findOne({ email });
  if (user) {
    user.name = name;
    user.role = role;
    user.password = hashed;
    user.phone = phone;
    await user.save();
    return user;
  }
  return User.create({
    name,
    email,
    password: hashed,
    role,
    phone,
    source: "seed",
    education: "B.E",
    university: "Test University",
    profession: role === "trainer" ? "Full Stack Trainer" : "Learner",
    employmentStatus: role === "trainer" ? "Working" : "Student",
    experience: role === "trainer" ? "5 years" : "0 years",
    skills: "JavaScript,React,Node",
  });
}

async function main() {
  if (!MEET_LINK || /meet\.jit\.si/i.test(MEET_LINK)) {
    throw new Error(
      "Set GOOGLE_MEET_TEST_LINK to a Google Meet URL (https://meet.google.com/...). Jitsi links are not allowed."
    );
  }

  await connectDB();

  const trainer = await upsertUser({
    name: "Meet Test Trainer",
    email: TRAINER_EMAIL,
    role: "trainer",
    phone: "9000000101",
  });

  const student = await upsertUser({
    name: "Meet Test Student",
    email: STUDENT_EMAIL,
    role: "student",
    phone: "9000000102",
  });

  const courseId = "GMEET-FS-01";
  let course = await Course.findOne({ courseId });
  if (!course) {
    course = await Course.create({
      courseName: "Full Stack (Meet Test)",
      courseId,
      courseDuration: 90,
      courseDurationMonths: 3,
      courseDescription: "Frontend · Backend · Database — classroom test course",
      instructor: [trainer._id],
      modules: [
        {
          title: "Frontend",
          sections: [
            { sectionName: "HTML & CSS basics", lessonType: "Theory" },
            { sectionName: "React components", lessonType: "Coding Practice" },
          ],
        },
        {
          title: "Backend",
          sections: [
            { sectionName: "Node & Express", lessonType: "Theory" },
            { sectionName: "REST APIs", lessonType: "Coding Practice" },
          ],
        },
        {
          title: "Database",
          sections: [
            { sectionName: "MongoDB modeling", lessonType: "Theory" },
            { sectionName: "Queries & indexes", lessonType: "Coding Practice" },
          ],
        },
      ],
    });
  } else {
    course.instructor = [trainer._id];
    await course.save();
  }

  const weekday = new Date().toLocaleDateString("en-US", {
    weekday: "long",
    timeZone: "Asia/Kolkata",
  });
  const classTiming = liveTimingAroundNow();
  const batchName = "Google Meet Live Test Batch";

  // Also clear the old Jitsi test batch link if it still exists
  await Batch.updateMany(
    { meetLink: { $regex: /meet\.jit\.si/i } },
    { $set: { meetLink: MEET_LINK } }
  );

  let batch = await Batch.findOne({ name: batchName, course: course._id });
  if (!batch) {
    batch = await Batch.create({
      name: batchName,
      course: course._id,
      courses: [course._id],
      trainers: [
        {
          trainer: trainer._id,
          assignedModules: [0, 1, 2],
          fromDate: new Date(),
          isCurrent: true,
        },
      ],
      students: [student._id],
      meetLink: MEET_LINK,
      classTiming,
      startDate: new Date(),
      daysOfWeek: [weekday],
      status: "active",
    });
  } else {
    batch.trainers = [
      {
        trainer: trainer._id,
        assignedModules: [0, 1, 2],
        fromDate: new Date(),
        isCurrent: true,
      },
    ];
    if (!batch.students.some((id) => String(id) === String(student._id))) {
      batch.students.push(student._id);
    }
    batch.status = "active";
    batch.daysOfWeek = [weekday];
    batch.classTiming = classTiming;
    batch.meetLink = MEET_LINK;
    await batch.save();
  }

  // Keep old Jitsi-named batch usable if trainer/student still use those accounts
  const legacy = await Batch.findOne({ name: "Jitsi Live Test Batch" });
  if (legacy) {
    legacy.meetLink = MEET_LINK;
    legacy.status = "active";
    legacy.classTiming = classTiming;
    legacy.daysOfWeek = [weekday];
    await legacy.save();
  }

  const alreadyEnrolled = (student.enrolledCourses || []).some(
    (e) => String(e.course) === String(course._id)
  );
  if (!alreadyEnrolled) {
    student.enrolledCourses = student.enrolledCourses || [];
    student.enrolledCourses.push({
      course: course._id,
      batch: batch._id,
      enrolledAt: new Date(),
    });
    await student.save();
  } else {
    student.enrolledCourses = student.enrolledCourses.map((e) => {
      if (String(e.course) === String(course._id)) {
        return { ...(e.toObject?.() ?? e), batch: batch._id };
      }
      return e;
    });
    await student.save();
  }

  console.log("\n=== Google Meet test batch ready ===");
  console.log(`Batch:   ${batch.name} (${batch._id})`);
  console.log(`Meet:    ${MEET_LINK}`);
  console.log(`Trainer: ${TRAINER_EMAIL} / ${PASSWORD}`);
  console.log(`Student: ${STUDENT_EMAIL} / ${PASSWORD}`);
  console.log(`Trainer classroom: /trainer-dashboard/batches/${batch._id}/classroom`);
  console.log("====================================\n");
}

main()
  .catch((err) => {
    console.error("seedGoogleMeetTestBatch failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.connection.close();
  });
