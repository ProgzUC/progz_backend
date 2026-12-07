import mongoose from "mongoose";

/**
 * Google Workspace Events subscription state (ChatGPT Phase 2).
 * Renew before expireTime; target is a Meet space.
 */
const meetSubscriptionSchema = new mongoose.Schema(
  {
    batch: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Batch",
      index: true,
    },
    meetSpaceName: { type: String, required: true, index: true },
    /** subscriptions/{id} */
    subscriptionName: { type: String, required: true, unique: true },
    eventTypes: { type: [String], default: [] },
    pubsubTopic: { type: String, default: null },
    expireTime: { type: Date, default: null },
    state: {
      type: String,
      enum: ["active", "expired", "error", "disabled"],
      default: "active",
    },
    lastError: { type: String, default: null },
    lastEventAt: { type: Date, default: null },
    lastRenewedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

export default mongoose.model("MeetSubscription", meetSubscriptionSchema);
