import mongoose from "mongoose";
import dotenv from "dotenv";
dotenv.config();
import ClassSession from "../models/ClassSession.js";
import "../models/Batch.js";
import { isSessionCurrentlyLive } from "../utils/getNextClassDate.js";

await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI);

const open = await ClassSession.find({ endTime: null })
  .populate("batch", "name classTiming daysOfWeek")
  .lean();

const now = new Date();
let ended = 0;
for (const session of open) {
  const live = isSessionCurrentlyLive(session, session.batch, now);
  console.log({
    batch: session.batch?.name,
    start: session.startTime,
    live,
  });
  if (!live) {
    await ClassSession.updateOne({ _id: session._id }, { $set: { endTime: now } });
    ended += 1;
  }
}

console.log(`Ended ${ended} stale session(s). Remaining open checked.`);
await mongoose.disconnect();
