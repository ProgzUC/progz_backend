import express from "express";
import {
  receiveMeetPubSubPush,
  meetEventsHealth,
} from "../controllers/meetEventsController.js";

const router = express.Router();

router.get("/health", meetEventsHealth);
/** Pub/Sub push — no JWT; optional GOOGLE_PUBSUB_PUSH_TOKEN */
router.post("/meet-events", receiveMeetPubSubPush);

export default router;
