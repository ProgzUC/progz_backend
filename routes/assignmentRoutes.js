import express from "express";
import { protect, authorizeRoles } from "../middlewares/authMiddleware.js";
import {
  createAssignment,
  listTrainerAssignments,
  listStudentAssignments,
  getAssignmentDetail,
  submitAssignment,
  reviewSubmission,
} from "../controllers/assignmentController.js";

const router = express.Router();

router.use(protect);

router.get("/mine", authorizeRoles("student"), listStudentAssignments);
router.get("/trainer", authorizeRoles("trainer", "admin"), listTrainerAssignments);
router.post("/", authorizeRoles("trainer", "admin"), createAssignment);
router.get("/:id", authorizeRoles("trainer", "admin", "student"), getAssignmentDetail);
router.post("/:id/submit", authorizeRoles("student"), submitAssignment);
router.patch(
  "/:id/review/:studentId",
  authorizeRoles("trainer", "admin"),
  reviewSubmission
);

export default router;
