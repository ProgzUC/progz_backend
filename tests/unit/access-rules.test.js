import test from "node:test";
import assert from "node:assert/strict";
import { validatePassword, MIN_PASSWORD_LENGTH } from "../../utils/passwordValidation.js";
import { isProperlyEnrolled } from "../../utils/studentCourseAccess.js";
import { getBatchCourseIds, resolveCourseIdsFromBody } from "../../utils/batchCourses.js";
import { getNextClassDate } from "../../utils/getNextClassDate.js";
import {
  canManageCourse,
  canManageBatch,
  normalizeRole,
} from "../../utils/authorizationHelpers.js";

test("password rules reject empty and short passwords", () => {
  assert.equal(validatePassword("").ok, false);
  assert.equal(validatePassword("short").ok, false);
  assert.match(validatePassword("short").message, new RegExp(String(MIN_PASSWORD_LENGTH)));
  assert.equal(validatePassword("Password1").ok, true);
});

test("course access requires the student to be on a batch that includes the course", () => {
  const studentId = "student-1";
  const courseId = "course-1";
  const batch = {
    students: [studentId],
    course: courseId,
    courses: [],
  };

  assert.equal(isProperlyEnrolled(studentId, courseId, batch), true);
  assert.equal(isProperlyEnrolled("other-student", courseId, batch), false);
  assert.equal(isProperlyEnrolled(studentId, "other-course", batch), false);
  assert.equal(isProperlyEnrolled(studentId, courseId, null), false);
});

test("batch course ids prefer the courses list and fall back to the primary course", () => {
  assert.deepEqual(resolveCourseIdsFromBody({ courses: ["a", "a", "b"] }), ["a", "b"]);
  assert.deepEqual(resolveCourseIdsFromBody({ course: "only" }), ["only"]);
  assert.deepEqual(getBatchCourseIds({ courses: ["c1"], course: "legacy" }), ["c1"]);
  assert.deepEqual(getBatchCourseIds({ course: "legacy" }), ["legacy"]);
});

test("next class is the upcoming matching weekday", () => {
  const next = getNextClassDate(["Monday", "Wednesday", "Friday"], {
    startTime: "23:59",
    timezone: "Asia/Kolkata",
  });
  assert.ok(next instanceof Date);
  assert.ok(next.getTime() + 90 * 60 * 1000 > Date.now());
  assert.equal(getNextClassDate([], { startTime: "10:00" }), null);
});

test("next class finds same weekday next week after today's window ends", () => {
  const now = new Date();
  const weekday = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    weekday: "long",
  }).format(now);
  // Class that already finished earlier today (01:00–02:00 IST)
  const next = getNextClassDate([weekday], {
    startTime: "01:00",
    endTime: "02:00",
    timezone: "Asia/Kolkata",
  });
  assert.ok(next instanceof Date, "expected next week's class");
  assert.ok(next.getTime() > Date.now(), "next occurrence should be in the future");
  const nextWeekday = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    weekday: "long",
  }).format(next);
  assert.equal(nextWeekday, weekday);
});

test("next class stays visible during live window after start", () => {
  const now = new Date();
  const weekday = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    weekday: "long",
  }).format(now);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const map = Object.fromEntries(parts.filter((p) => p.type !== "literal").map((p) => [p.type, p.value]));
  const hour = Number(map.hour);
  const minute = Number(map.minute);
  // Class started 15 minutes ago, ends in 45 minutes
  const startMinuteTotal = hour * 60 + minute - 15;
  const endMinuteTotal = hour * 60 + minute + 45;
  const sh = Math.floor(((startMinuteTotal % 1440) + 1440) % 1440 / 60);
  const sm = ((startMinuteTotal % 1440) + 1440) % 1440 % 60;
  const eh = Math.floor(((endMinuteTotal % 1440) + 1440) % 1440 / 60);
  const em = ((endMinuteTotal % 1440) + 1440) % 1440 % 60;
  const startTime = `${String(sh).padStart(2, "0")}:${String(sm).padStart(2, "0")}`;
  const endTime = `${String(eh).padStart(2, "0")}:${String(em).padStart(2, "0")}`;
  const next = getNextClassDate([weekday], {
    startTime,
    endTime,
    timezone: "Asia/Kolkata",
  });
  assert.ok(next instanceof Date, "expected live class to still resolve");
  assert.ok(next.getTime() <= Date.now(), "start should be in the past");
});

test("role helpers keep course and batch management with the assigned staff", () => {
  assert.equal(normalizeRole("instructor"), "trainer");
  const trainer = { user: { id: "t1", role: "trainer" } };
  const student = { user: { id: "s1", role: "student" } };
  const course = { instructor: ["t1"] };
  const batch = { trainers: [{ trainer: "t1" }] };

  assert.equal(canManageCourse(trainer, course), true);
  assert.equal(canManageCourse(student, course), false);
  assert.equal(canManageBatch(trainer, batch), true);
  assert.equal(canManageBatch(student, batch), false);
});
