/**
 * Clears leftover meet.jit.si batch links so classroom uses Google Meet only.
 * Optionally set GOOGLE_MEET_TEST_LINK to replace them.
 *
 * Usage: node scripts/migrateJitsiMeetLinksToGoogle.js
 */
import dotenv from "dotenv";
import connectDB from "../config/db.js";
import Batch from "../models/Batch.js";

dotenv.config();

const REPLACEMENT = (process.env.GOOGLE_MEET_TEST_LINK || "").trim();

async function main() {
  await connectDB();

  const filter = { meetLink: { $regex: /meet\.jit\.si/i } };
  const found = await Batch.find(filter).select("name meetLink").lean();

  if (!found.length) {
    console.log("No batches still using meet.jit.si links.");
    return;
  }

  console.log(`Found ${found.length} batch(es) with Jitsi links:`);
  found.forEach((b) => console.log(` - ${b.name}: ${b.meetLink}`));

  const nextLink = REPLACEMENT || "";
  const result = await Batch.updateMany(filter, { $set: { meetLink: nextLink } });

  console.log(`Updated ${result.modifiedCount} batch(es).`);
  if (nextLink) {
    console.log(`New meetLink: ${nextLink}`);
  } else {
    console.log(
      "meetLink cleared. Set a Google Meet URL in Admin → Batch edit, or re-run with GOOGLE_MEET_TEST_LINK=https://meet.google.com/xxx-xxxx-xxx"
    );
  }
}

main()
  .catch((err) => {
    console.error("migrateJitsiMeetLinksToGoogle failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    const mongoose = await import("mongoose");
    await mongoose.default.connection.close();
  });
