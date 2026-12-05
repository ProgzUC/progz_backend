import User from "../models/User.js";
import Course from "../models/Course.js";
import Batch from "../models/Batch.js";
import ClassSession from "../models/ClassSession.js";
import bcrypt from "bcryptjs";
import { validatePassword } from "../utils/passwordValidation.js";
import { revokeRefreshToken } from "../utils/refreshTokenStore.js";
import { clearAuthCookies } from "../utils/cookieAuth.js";
import { filterCompletedForCourse } from "../utils/batchCourses.js";
import { isProperlyEnrolled } from "../utils/studentCourseAccess.js";
import {
  getNextClassDate,
  isSessionCurrentlyLive,
  getLiveWindowEnd,
} from "../utils/getNextClassDate.js";

function plainText(html) {
    if (!html) return "";
    return String(html)
        .replace(/<br\s*\/?>/gi, " ")
        .replace(/<[^>]*>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/\s+/g, " ")
        .trim();
}

function formatDurationLabel(hours, months) {
    const parts = [];
    const monthsNum = Number(months);
    if (Number.isFinite(monthsNum) && monthsNum > 0) {
        parts.push(`${monthsNum} month${monthsNum === 1 ? "" : "s"}`);
    }
    const hoursNum = Number(hours);
    if (Number.isFinite(hoursNum) && hoursNum > 0) {
        parts.push(`${hoursNum} hour${hoursNum === 1 ? "" : "s"}`);
    }
    return parts.join(" · ") || "Self-paced";
}

function resolveNextClassAt(batch) {
    const startTime = batch?.classTiming?.startTime;
    const days = Array.isArray(batch?.daysOfWeek) ? batch.daysOfWeek : [];
    if (!startTime || days.length === 0) return null;
    try {
        const next = getNextClassDate(days, batch.classTiming);
        return next ? next.toISOString() : null;
    } catch {
        return null;
    }
}

function pickContinueLesson(modules) {
    let first = null;
    let lastReleased = null;
    (modules || []).forEach((module, moduleIndex) => {
        (module.sections || []).forEach((section, sectionIndex) => {
            const lesson = {
                moduleIndex,
                sectionIndex,
                title: section.sectionName || section.title || "Lesson",
                moduleName: module.moduleName || module.title || "",
            };
            if (!first) first = lesson;
            if (section.isCompleted) lastReleased = lesson;
        });
    });
    return lastReleased || first;
}

function summarizeCatalogCourse(course, enrolledIds) {
    const modules = course.modules || [];
    const lessonCount = modules.reduce((acc, module) => acc + (module.sections?.length || 0), 0);
    const instructors = (course.instructor || [])
        .map((person) => (person && typeof person === "object" ? person.name : null))
        .filter(Boolean);

    return {
        id: course._id,
        courseId: course._id,
        code: course.courseId,
        title: course.courseName,
        description: plainText(course.courseDescription),
        thumbnail: course.thumbnail?.url || null,
        durationLabel: formatDurationLabel(course.courseDuration, course.courseDurationMonths),
        moduleCount: modules.length,
        lessonCount,
        instructors,
        enrolled: enrolledIds.has(String(course._id)),
    };
}

function pickContinueLearning(enrolledCourses) {
    if (!enrolledCourses.length) return null;
    const incomplete = enrolledCourses.filter((course) => (course.progressPercentage || 0) < 100);
    const pool = incomplete.length ? incomplete : enrolledCourses;
    const withProgress = pool.filter((course) => (course.progressPercentage || 0) > 0);
    const ranked = (withProgress.length ? withProgress : pool).slice().sort((a, b) => {
        const aNext = a.nextClassAt ? new Date(a.nextClassAt).getTime() : Number.POSITIVE_INFINITY;
        const bNext = b.nextClassAt ? new Date(b.nextClassAt).getTime() : Number.POSITIVE_INFINITY;
        if (aNext !== bNext) return aNext - bNext;
        return (b.progressPercentage || 0) - (a.progressPercentage || 0);
    });
    const course = ranked[0];
    return {
        courseId: course.courseId,
        courseName: course.courseName,
        progressPercentage: course.progressPercentage,
        completedLessons: course.completedLessons,
        totalLessons: course.totalLessons,
        batchId: course.batchId,
        batchName: course.batchName,
        lesson: course.continueLesson || null,
        nextClassAt: course.nextClassAt || null,
    };
}

function pickNextClass(enrolledCourses) {
    const live = enrolledCourses.filter((course) => course.isLiveSession);
    const upcoming = enrolledCourses
        .filter((course) => course.nextClassAt || course.isLiveSession)
        .slice()
        .sort((a, b) => {
            if (Boolean(a.isLiveSession) !== Boolean(b.isLiveSession)) {
                return a.isLiveSession ? -1 : 1;
            }
            const aNext = a.nextClassAt ? new Date(a.nextClassAt).getTime() : Number.POSITIVE_INFINITY;
            const bNext = b.nextClassAt ? new Date(b.nextClassAt).getTime() : Number.POSITIVE_INFINITY;
            return aNext - bNext;
        });
    const course = (live[0] || upcoming[0]);
    if (!course) return null;
    return {
        courseId: course.courseId,
        courseName: course.courseName,
        batchId: course.batchId,
        batchName: course.batchName,
        nextClassAt: course.nextClassAt,
        classTiming: course.classTiming,
        daysOfWeek: course.daysOfWeek,
        meetLink: course.meetLink,
        isLiveSession: Boolean(course.isLiveSession),
        liveSessionId: course.liveSessionId || null,
        liveSessionStartedAt: course.liveSessionStartedAt || null,
    };
}

/**
 * @desc    Get student profile
 * @route   GET /api/student/profile
 * @access  Private (Student)
 */
export async function getStudentProfile(req, res) {
    try {
        const studentId = req.user.id;

        const user = await User.findById(studentId).select("-password").lean();

        if (!user) {
            return res.status(404).json({ message: "User not found" });
        }

        res.json({
            name: user.name,
            email: user.email,
            phone: user.phone || "",
            profileImage: user.profileImage || "",
            // New fields
            altPhone: user.altPhone || "",
            dob: user.dob || "",
            gender: user.gender || "",
            education: user.education || "",
            university: user.university || "",
            profession: user.profession || "",
            employmentStatus: user.employmentStatus || "",
            experience: user.experience || "",
            skills: user.skills || "",

            // Mapped/Legacy fields if frontend still expects them
            location: user.address || "", // Map address to location
            jobTitle: user.profession || "", // Map profession to jobTitle
            role: user.role
        });
    } catch (error) {
        console.error("Get profile error:", error);
        res.status(500).json({ message: "Failed to fetch profile" });
    }
}

/**
 * @desc    Update student profile
 * @route   PUT /api/student/profile
 * @access  Private (Student)
 */
export async function updateStudentProfile(req, res) {
    try {
        const studentId = req.user.id;
        // Accept both new and old field names for compatibility
        const {
            phone, location, education, jobTitle,
            altPhone, dob, gender, university, profession,
            employmentStatus, experience, skills,
            profileImage,
            password,
            newPassword,
            currentPassword,
            confirmPassword,
        } = req.body;

        const nextPassword = newPassword ?? password;
        if (nextPassword != null && String(nextPassword).trim() !== "") {
            if (!currentPassword) {
                return res.status(400).json({
                    message: "Current password is required to set a new password",
                });
            }

            const passwordCheck = validatePassword(nextPassword);
            if (!passwordCheck.ok) {
                return res.status(400).json({ message: passwordCheck.message });
            }

            const existingUser = await User.findById(studentId);
            if (!existingUser) {
                return res.status(404).json({ message: "User not found" });
            }

            const isMatch = await bcrypt.compare(currentPassword, existingUser.password);
            if (!isMatch) {
                return res.status(401).json({ message: "Current password is incorrect" });
            }

            existingUser.password = await bcrypt.hash(nextPassword, 10);
            await revokeRefreshToken(existingUser._id);
            await existingUser.save();
            clearAuthCookies(res);
        }

        const updateData = {
            phone,
            education,
            // Map legacy to new schema
            address: location,
            profession: profession || jobTitle,
            // New fields
            altPhone,
            dob,
            gender,
            university,
            employmentStatus,
            experience,
            skills
            , profileImage
        };

        // Remove undefined fields
        Object.keys(updateData).forEach(key => updateData[key] === undefined && delete updateData[key]);

        const user = await User.findByIdAndUpdate(
            studentId,
            updateData,
            { new: true, runValidators: true }
        ).select("-password").lean();

        if (!user) {
            return res.status(404).json({ message: "User not found" });
        }

        res.json({
            name: user.name,
            email: user.email,
            phone: user.phone,
            address: user.address,
            altPhone: user.altPhone,
            dob: user.dob,
            gender: user.gender,
            education: user.education,
            university: user.university,
            profession: user.profession,
            employmentStatus: user.employmentStatus,
            experience: user.experience,
            skills: user.skills,
            profileImage: user.profileImage,

            // Legacy responses
            location: user.address,
            jobTitle: user.profession,
            role: user.role
        });
    } catch (error) {
        console.error("Update profile error:", error);
        res.status(500).json({ message: "Failed to update profile" });
    }
}

/**
 * @desc    Change student password
 * @route   POST /api/student/change-password
 * @access  Private (Student)
 */
export async function changePassword(req, res) {
    try {
        const studentId = req.user.id;
        const { currentPassword, newPassword } = req.body;

        if (!currentPassword || !newPassword) {
            return res.status(400).json({ message: "All fields are required" });
        }

        const passwordCheck = validatePassword(newPassword);
        if (!passwordCheck.ok) {
            return res.status(400).json({ message: passwordCheck.message });
        }

        const user = await User.findById(studentId);
        if (!user) {
            return res.status(404).json({ message: "User not found" });
        }

        // Verify current password
        const isMatch = await bcrypt.compare(currentPassword, user.password);
        if (!isMatch) {
            return res.status(401).json({ message: "Current password is incorrect" });
        }

        // Hash and update new password
        const salt = await bcrypt.genSalt(10);
        user.password = await bcrypt.hash(newPassword, salt);
        await revokeRefreshToken(user._id);
        await user.save();
        clearAuthCookies(res);

        res.json({
            message: "Password changed successfully. Please log in again.",
        });
    } catch (error) {
        console.error("Change password error:", error);
        res.status(500).json({ message: "Failed to change password" });
    }
}

/**
 * @desc    Get student's enrolled courses with progress
 * @route   GET /api/student/my-courses
 * @access  Private (Student)
 */
export async function getStudentCourses(req, res) {
    try {
        const studentId = req.user.id;

        const user = await User.findById(studentId)
            .populate({ path: "enrolledCourses.course", select: "courseName modules thumbnail instructor" })
            .populate({ path: "enrolledCourses.batch", select: "name students sectionProgress meetLink classTiming daysOfWeek status course courses" })
            .lean();

        if (!user) return res.status(404).json({ message: "User not found" });

        const batchIds = [
            ...new Set(
                (user.enrolledCourses || [])
                    .map((ec) => String(ec?.batch?._id || ec?.batch || ""))
                    .filter((id) => id && /^[a-f\d]{24}$/i.test(id))
            ),
        ];

        const openSessions = batchIds.length
            ? await ClassSession.find({
                  batch: { $in: batchIds },
                  endTime: null,
              })
                  .select("_id batch startTime trainerJoinedAt")
                  .lean()
            : [];

        // Auto-close sessions that are past the batch schedule end (stale LIVE sessions)
        const batchesForTiming = batchIds.length
            ? await Batch.find({ _id: { $in: batchIds } })
                  .select("_id classTiming")
                  .lean()
            : [];
        const timingByBatch = new Map(
            batchesForTiming.map((b) => [String(b._id), b.classTiming || null])
        );

        const liveByBatch = new Map();
        const staleSessionIds = [];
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
            const batchKey = String(session.batch);
            const timing = timingByBatch.get(batchKey);
            const sessionDay = session.startTime ? istDayKey(session.startTime) : null;
            const sameDay = !sessionDay || !todayKey || sessionDay === todayKey;
            if (isSessionCurrentlyLive(session, timing) && sameDay) {
                liveByBatch.set(batchKey, session);
            } else {
                const endAt = getLiveWindowEnd(session.startTime, timing) || new Date();
                staleSessionIds.push({ id: session._id, endAt });
            }
        }

        if (staleSessionIds.length) {
            await Promise.all(
                staleSessionIds.map(({ id, endAt }) =>
                    ClassSession.updateOne(
                        { _id: id, endTime: null },
                        { $set: { endTime: endAt } }
                    ).catch((err) =>
                        console.error("Failed to auto-end stale class session", id, err)
                    )
                )
            );
        }

        const enrolledCourses = [];

        for (const ec of user.enrolledCourses || []) {
            if (!ec) continue;
            const courseDoc = ec.course;
            const batch = ec.batch;

            // Skip deleted courses and enrollments that are not on an active batch roster
            if (!courseDoc || !courseDoc._id) continue;
            if (!isProperlyEnrolled(studentId, courseDoc._id, batch)) continue;

            const totalSections =
                courseDoc?.modules?.reduce(
                    (acc, m) => acc + (m.sections?.length || 0),
                    0
                ) || 0;

            let completedList = [];
            if (batch && Array.isArray(batch.sectionProgress)) {
                const primaryCourseId = batch.course?._id || batch.course;
                completedList = filterCompletedForCourse(
                    batch.sectionProgress,
                    courseDoc._id,
                    primaryCourseId
                );
            }

            const completedLessons = completedList.length;
            const progressPercentage =
                totalSections > 0
                    ? Math.round((completedLessons / totalSections) * 100)
                    : 0;

            const modules = (courseDoc?.modules || []).map((module, modIdx) => ({
                moduleName: module.title,
                title: module.title,
                sections: (module.sections || []).map((section, secIdx) => {
                    const isCompleted = completedList.some(
                        c => c.moduleIndex === modIdx && c.sectionIndex === secIdx
                    );

                    return {
                        sectionName: section.sectionName,
                        title: section.sectionName,
                        isCompleted,
                    };
                }),
            }));

            const batchId = batch?._id || null;
            const liveSession = batchId ? liveByBatch.get(String(batchId)) : null;
            // Always use schedule clock (IST) for nextClassAt — never swap in session.startTime
            // (that caused 17:56 UTC → 11:26 PM IST on the student popup).
            const nextClassAt = resolveNextClassAt(batch);
            const nextIsToday =
                Boolean(nextClassAt) && istDayKey(nextClassAt) === todayKey;
            const isLiveSession = Boolean(liveSession && nextIsToday);

            enrolledCourses.push({
                courseId: courseDoc?._id,
                courseName: courseDoc?.courseName,
                thumbnail: courseDoc?.thumbnail || null,
                courseImage: courseDoc?.thumbnail || null,
                batchId,
                batchName: batch?.name || null,
                meetLink: batch?.meetLink || null,
                classTiming: batch?.classTiming || null,
                daysOfWeek: batch?.daysOfWeek || [],
                batchStatus: batch?.status || null,
                enrolledAt: ec.enrolledAt,
                totalLessons: totalSections,
                completedLessons,
                progressPercentage,
                nextClassAt,
                isLiveSession,
                liveSessionId: isLiveSession ? liveSession?._id || null : null,
                liveSessionStartedAt:
                    isLiveSession && liveSession?.startTime
                        ? new Date(liveSession.startTime).toISOString()
                        : null,
                continueLesson: pickContinueLesson(modules),
                modules,
            });
        }

        res.json({
            enrolledCourses,
            continueLearning: pickContinueLearning(enrolledCourses),
            nextClass: pickNextClass(enrolledCourses),
        });
    } catch (error) {
        console.error("Get courses error:", error);
        res.status(500).json({ message: "Failed to fetch courses" });
    }
}

/**
 * @desc    Batches assigned to the logged-in student (separate from course list)
 * @route   GET /api/student/my-batches
 * @access  Private (Student)
 */
export async function getStudentBatches(req, res) {
    try {
        const studentId = req.user.id;

        const user = await User.findById(studentId)
            .select("enrolledCourses")
            .populate({ path: "enrolledCourses.course", select: "courseName modules" })
            .lean();
        if (!user) return res.status(404).json({ message: "User not found" });

        const enrollmentBatchIds = [
            ...new Set(
                (user.enrolledCourses || [])
                    .map((ec) => String(ec?.batch?._id || ec?.batch || ""))
                    .filter((id) => id && /^[a-f\d]{24}$/i.test(id))
            ),
        ];

        const batchQuery =
            enrollmentBatchIds.length > 0
                ? {
                      $or: [
                          { students: studentId },
                          { _id: { $in: enrollmentBatchIds } },
                      ],
                  }
                : { students: studentId };

        const batches = await Batch.find(batchQuery)
            .populate("course", "courseName")
            .populate("courses", "courseName")
            .lean();

        const byId = new Map(batches.map((b) => [String(b._id), b]));
        const progressByBatch = new Map();

        for (const ec of user.enrolledCourses || []) {
            const bid = String(ec?.batch || "");
            const batch = byId.get(bid);
            const courseDoc = ec.course;
            if (!bid || !batch || !courseDoc?._id) continue;
            if (!isProperlyEnrolled(studentId, courseDoc._id, batch)) continue;

            const totalSections =
                courseDoc.modules?.reduce((acc, m) => acc + (m.sections?.length || 0), 0) || 0;
            const primaryCourseId = batch.course?._id || batch.course;
            const completedList = Array.isArray(batch.sectionProgress)
                ? filterCompletedForCourse(batch.sectionProgress, courseDoc._id, primaryCourseId)
                : [];

            if (!progressByBatch.has(bid)) {
                progressByBatch.set(bid, { completed: 0, total: 0, courses: [] });
            }
            const bucket = progressByBatch.get(bid);
            bucket.total += totalSections;
            bucket.completed += completedList.length;
            bucket.courses.push({
                courseId: courseDoc._id,
                courseName: courseDoc.courseName,
                progressPercentage:
                    totalSections > 0
                        ? Math.round((completedList.length / totalSections) * 100)
                        : 0,
            });
        }

        const mapped = [...byId.values()].map((batch) => {
            const bid = String(batch._id);
            const progress = progressByBatch.get(bid) || { completed: 0, total: 0, courses: [] };
            const courseNameList = [
                batch.course?.courseName,
                ...(batch.courses || [])
                    .map((c) => c?.courseName)
                    .filter((n) => n && n !== batch.course?.courseName),
            ].filter(Boolean);

            const timingStr = batch.classTiming
                ? `${batch.classTiming.startTime || ""} - ${batch.classTiming.endTime || ""} ${batch.classTiming.timezone || ""}`.trim()
                : null;

            return {
                batchId: batch._id,
                batchName: batch.name,
                status: batch.status,
                startDate: batch.startDate || null,
                endDate: batch.endDate || null,
                timing: timingStr,
                classTiming: batch.classTiming || null,
                daysOfWeek: batch.daysOfWeek || [],
                meetLink: batch.meetLink || null,
                courseNames: courseNameList,
                courses: progress.courses?.length
                    ? progress.courses
                    : courseNameList.map((name, i) => ({
                          courseId: batch.courses?.[i]?._id || batch.course?._id || null,
                          courseName: name,
                          progressPercentage: 0,
                      })),
                completionPercentage:
                    progress.total > 0
                        ? Math.round((progress.completed / progress.total) * 100)
                        : 0,
                nextClassAt: resolveNextClassAt(batch),
            };
        });

        const activeBatches = mapped.filter(
            (b) => b.status === "active" || b.status === "upcoming"
        );
        const completedBatches = mapped.filter((b) => b.status === "completed");

        res.json({
            activeBatches,
            completedBatches,
            stats: {
                activeBatches: activeBatches.length,
                completedBatches: completedBatches.length,
            },
        });
    } catch (error) {
        console.error("Get student batches error:", error);
        res.status(500).json({ message: "Failed to fetch batches" });
    }
}


/**
 * @desc    Get detailed progress for a specific course
 * @route   GET /api/student/course/:courseId/progress
 * @access  Private (Student)
 */
export async function getCourseProgress(req, res) {
    try {
        const studentId = req.user.id;
        const { courseId } = req.params;

        // Return course and enrollment + batch-based progress info
        const user = await User.findById(studentId).lean();
        if (!user) return res.status(404).json({ message: 'User not found' });

        const enrollment = (user.enrolledCourses || []).find(ec => String(ec.course) === String(courseId)) || null;
        const batch = enrollment?.batch
            ? await Batch.findById(enrollment.batch).lean()
            : null;

        if (!isProperlyEnrolled(studentId, courseId, batch)) {
            return res.status(403).json({ message: "You are not enrolled in this course" });
        }

        const course = await Course.findById(courseId).lean();
        if (!course) return res.status(404).json({ message: 'Course not found' });

        // Compute totals from course modules
        const totalSections = (course.modules || []).reduce(
            (acc, mod) => acc + (mod.sections?.length || 0),
            0
        );

        // Compute completed sections in the batch for THIS course only
        let completedSections = 0;
        let completedList = [];
        if (batch && Array.isArray(batch.sectionProgress)) {
            const primaryCourseId = batch.course?._id || batch.course;
            completedList = filterCompletedForCourse(
                batch.sectionProgress,
                courseId,
                primaryCourseId
            ).map((sp) => ({
                moduleIndex: sp.moduleIndex,
                sectionIndex: sp.sectionIndex,
                courseId: sp.courseId || primaryCourseId,
                isCompleted: true,
                completionTime: sp.completionTime,
            }));
            completedSections = completedList.length;
        }

        const completionPercentage = totalSections > 0 ? Math.round((completedSections / totalSections) * 100) : 0;
        const canAccessRecordings = Boolean(user.canAccessRecordings);

        const batchInfo = batch
            ? {
                batchId: batch._id,
                batchName: batch.name,
                startDate: batch.startDate,
                endDate: batch.endDate,
                status: batch.status,
                classTiming: batch.classTiming,
                meetLink: batch.meetLink,
                daysOfWeek: batch.daysOfWeek,
                nextClassAt: resolveNextClassAt(batch),
            }
            : null;

        res.json({
            course: {
                _id: course._id,
                courseId: course._id,
                courseName: course.courseName,
                thumbnail: course.thumbnail,
                instructor: course.instructor,

                // Full modules with section data + module-level videos (when unlocked)
                modules: (course.modules || []).map((module, modIdx) => {
                    const sections = (module.sections || []).map((section, secIdx) => {
                        const isCompleted = completedList.some(
                            (c) => c.moduleIndex === modIdx && c.sectionIndex === secIdx
                        );

                        const rawVideos = section.videoReferences || section.videos || [];
                        const videos = canAccessRecordings ? rawVideos : [];

                        return {
                            sectionName: section.sectionName || section.title,
                            title: section.title || section.sectionName,

                            learningMaterialNotes: section.learningMaterialNotes || section.notes || "",
                            notes: section.notes || section.learningMaterialNotes || "",
                            learningMaterialFile: section.learningMaterialFile || [],
                            learningMaterialFiles: section.learningMaterialFile || [],

                            codeChallengeInstructions: section.codeChallengeInstructions || "",
                            codeChallengeFile: section.codeChallengeFile || [],
                            codeChallengeFiles: section.codeChallengeFile || [],

                            videos,
                            videoReferences: videos,
                            recordingsLocked: !canAccessRecordings && rawVideos.length > 0,

                            isCompleted,
                        };
                    });

                    // Module videos unlock when any lesson in the module is released
                    const moduleUnlocked = sections.some((s) => s.isCompleted === true);
                    const rawModuleVideos = module.videoReferences || module.videos || [];
                    const moduleVideos =
                        moduleUnlocked && canAccessRecordings ? rawModuleVideos : [];
                    const moduleRecordingsLocked =
                        moduleUnlocked && !canAccessRecordings && rawModuleVideos.length > 0;

                    return {
                        moduleName: module.title || module.moduleName,
                        title: module.title || module.moduleName,
                        videos: moduleVideos,
                        videoReferences: moduleVideos,
                        recordingsLocked: moduleRecordingsLocked,
                        moduleUnlocked,
                        sections,
                    };
                })
            },
            enrollment,
            enrollmentDate: enrollment?.enrolledAt,
            batch: batchInfo,
            canAccessRecordings,
            progress: {
                totalSections,
                completedSections,
                completionPercentage,
                completedList,
            },
            lessonProgress: completedList // Frontend expects this
        });
    } catch (error) {
        console.error("Get course progress error:", error);
        res.status(500).json({ message: "Failed to fetch course progress" });
    }
}

const catalogSelect = "courseName courseId thumbnail courseDescription courseDuration courseDurationMonths modules.title modules.sections.sectionName instructor";

/**
 * @desc    Catalog of academy courses for the logged-in student
 * @route   GET /api/student/catalog
 * @access  Private (Student)
 */
export async function getStudentCatalog(req, res) {
    try {
        const [courses, user] = await Promise.all([
            Course.find({})
                .select(catalogSelect)
                .populate("instructor", "name")
                .sort({ courseName: 1 })
                .lean(),
            User.findById(req.user.id).select("enrolledCourses").lean(),
        ]);

        const batchIds = [...new Set(
            (user?.enrolledCourses || []).map((entry) => entry.batch).filter(Boolean).map(String)
        )];
        const batches = batchIds.length
            ? await Batch.find({ _id: { $in: batchIds } }).select("students course courses").lean()
            : [];
        const batchById = new Map(batches.map((batch) => [String(batch._id), batch]));
        const enrolledIds = new Set(
            (user?.enrolledCourses || [])
                .filter((entry) => isProperlyEnrolled(
                    req.user.id,
                    entry.course,
                    batchById.get(String(entry.batch))
                ))
                .map((entry) => String(entry.course))
        );

        res.json({
            courses: courses.map((course) => summarizeCatalogCourse(course, enrolledIds)),
        });
    } catch (error) {
        console.error("Get student catalog error:", error);
        res.status(500).json({ message: "Failed to fetch course catalog" });
    }
}

/**
 * @desc    Public-safe outline for one catalog course
 * @route   GET /api/student/catalog/:courseId
 * @access  Private (Student)
 */
export async function getStudentCatalogCourse(req, res) {
    try {
        const { courseId } = req.params;
        const course = await Course.findById(courseId)
            .select(catalogSelect)
            .populate("instructor", "name")
            .lean();

        if (!course) return res.status(404).json({ message: "Course not found" });

        const user = await User.findById(req.user.id)
            .select("enrolledCourses")
            .lean();
        const enrolledIds = new Set(
            (user?.enrolledCourses || []).map((entry) => String(entry.course))
        );
        const summary = summarizeCatalogCourse(course, enrolledIds);

        const enrollment = (user?.enrolledCourses || []).find(
            (entry) => String(entry.course) === String(course._id)
        ) || null;

        let batch = null;
        if (enrollment?.batch) {
            batch = await Batch.findById(enrollment.batch)
                .select("name students meetLink classTiming daysOfWeek status course courses")
                .lean();
        }
        const properlyEnrolled = isProperlyEnrolled(req.user.id, course._id, batch);
        if (!properlyEnrolled) batch = null;
        summary.enrolled = properlyEnrolled;

        const modules = (course.modules || []).map((module) => ({
            title: module.title,
            lessons: properlyEnrolled
                ? (module.sections || []).map((section) => section.sectionName).filter(Boolean)
                : [],
        }));

        res.json({
            course: {
                ...summary,
                modules,
                batchId: batch?._id || null,
                batchName: batch?.name || null,
                meetLink: batch?.meetLink || null,
                classTiming: batch?.classTiming || null,
                daysOfWeek: batch?.daysOfWeek || [],
                nextClassAt: resolveNextClassAt(batch),
                enrolledAt: enrollment?.enrolledAt || null,
            },
        });
    } catch (error) {
        console.error("Get catalog course error:", error);
        if (error.kind === "ObjectId" || error.name === "CastError") {
            return res.status(404).json({ message: "Course not found" });
        }
        res.status(500).json({ message: "Failed to fetch course" });
    }
}