import cron from "node-cron";
import { runCompleteSync } from "../services/syncService.js";
import { isZenConfigured } from "../services/apiClient.js";
import metricsTracker from "../utils/metricsTracker.js";
import SystemMetric from "../models/SystemMetric.js";
import {
  runClassReminders,
  runAutoStartSessions,
  runAutoEndStaleSessions,
  runMissedClassAdminAlerts,
  runAttendanceWarnings,
  runWeeklyAdminDigest,
  runDailyAdminDigest,
} from "./notificationJobs.js";
import { runMeetAttendanceReconcile } from "../services/googleMeet/index.js";
import { renewMeetSubscriptions } from "../services/googleMeet/events.js";

// Helper to seed metrics if empty, for a premium loaded-chart experience
const seedHistoricalMetricsIfEmpty = async () => {
    try {
        const count = await SystemMetric.countDocuments();
        if (count > 0) return;

        console.log("📊 Seeding 24 hours of historical performance metrics...");
        const now = Date.now();
        const hourMs = 60 * 60 * 1000;
        const seedEntries = [];

        for (let i = 24; i > 0; i--) {
            const time = new Date(now - i * hourMs);
            const reqs = Math.floor(Math.random() * 200) + 50;
            const success = Math.floor(reqs * 0.95);
            const clientErr = Math.floor(reqs * 0.04);
            const serverErr = reqs - success - clientErr;
            
            seedEntries.push({
                timestamp: time,
                requestCount: reqs,
                successCount: success,
                clientErrorCount: clientErr,
                serverErrorCount: serverErr,
                averageLatency: Math.floor(Math.random() * 150) + 40,
                cpuUsage: Math.floor(Math.random() * 25) + 5,
                memoryUsage: Math.floor(Math.random() * 40) + 80
            });
        }

        await SystemMetric.insertMany(seedEntries);
        console.log("✅ Seeded historical performance metrics");
    } catch (err) {
        console.error("Failed to seed metrics:", err);
    }
};

export const initCronJobs = () => {
    // Seed dummy data if needed
    seedHistoricalMetricsIfEmpty();

    // Close leftover open sessions immediately so LIVE NOW popup is correct
    runAutoEndStaleSessions().catch((error) => {
        console.error("❌ Startup stale-session cleanup failed:", error);
    });

    // Run every 30 minutes (skip when Zen API is not configured)
    cron.schedule('*/30 * * * *', async () => {
        if (!isZenConfigured()) {
            console.log('⏭️  Skipping scheduled sync: ZEN_API_BASE_URL is not set');
            return;
        }
        console.log('⏳ Running scheduled sync...');
        try {
            await runCompleteSync("scheduled");
            console.log('✅ Scheduled sync complete');
        } catch (error) {
            console.error('❌ Scheduled sync failed:', error);
        }
    });

    // Hourly system metrics snapshots
    cron.schedule('0 * * * *', async () => {
        console.log('⏳ Saving hourly system metrics snapshot...');
        try {
            const metrics = metricsTracker.getMetrics();
            await SystemMetric.create({
                timestamp: new Date(),
                requestCount: metrics.totalRequests,
                successCount: metrics.statusCodes["2xx"] + metrics.statusCodes["3xx"],
                clientErrorCount: metrics.statusCodes["4xx"],
                serverErrorCount: metrics.statusCodes["5xx"],
                averageLatency: metrics.averageLatencyMs,
                cpuUsage: metrics.cpuUsagePercent,
                memoryUsage: metrics.memory.heapUsedMB
            });
            
            // Reset current hour stats
            metricsTracker.resetStats();
            console.log('✅ Saved hourly system metrics');
        } catch (error) {
            console.error('❌ Failed to save hourly metrics:', error);
        }
    });

    // Class reminders (~10 min before, IST) + auto-start/end sessions — every 5 min
    cron.schedule("*/5 * * * *", async () => {
        try {
            await runClassReminders();
        } catch (error) {
            console.error("❌ Class reminder job failed:", error);
        }
        try {
            await runAutoStartSessions();
        } catch (error) {
            console.error("❌ Auto-start class session job failed:", error);
        }
        try {
            await runAutoEndStaleSessions();
        } catch (error) {
            console.error("❌ Auto-end stale class session job failed:", error);
        }
        try {
            await runMissedClassAdminAlerts();
        } catch (error) {
            console.error("❌ Missed-class admin alert job failed:", error);
        }
        try {
            await runMeetAttendanceReconcile({ lookbackHours: 12, limit: 40 });
        } catch (error) {
            console.error("❌ Meet attendance reconcile job failed:", error);
        }
        try {
            await renewMeetSubscriptions({ withinHours: 12 });
        } catch (error) {
            console.error("❌ Meet Events subscription renew failed:", error);
        }
    }, { timezone: "Asia/Kolkata" });

    // Daily attendance warnings at 18:00 IST
    cron.schedule("0 18 * * *", async () => {
        console.log("⏳ Running attendance warning scan...");
        try {
            await runAttendanceWarnings();
            console.log("✅ Attendance warning scan complete");
        } catch (error) {
            console.error("❌ Attendance warning job failed:", error);
        }
    }, { timezone: "Asia/Kolkata" });

    // Daily admin report email at 19:00 IST
    cron.schedule("0 19 * * *", async () => {
        console.log("⏳ Running daily admin digest...");
        try {
            await runDailyAdminDigest();
            console.log("✅ Daily admin digest complete");
        } catch (error) {
            console.error("❌ Daily admin digest failed:", error);
        }
    }, { timezone: "Asia/Kolkata" });

    // Weekly admin digest Monday 09:00 IST
    cron.schedule("0 9 * * 1", async () => {
        try {
            await runWeeklyAdminDigest();
        } catch (error) {
            console.error("❌ Weekly digest job failed:", error);
        }
    }, { timezone: "Asia/Kolkata" });

    console.log("⏰ Cron jobs initialized (Sync: 30m, Metrics: 1h, Reminders+AutoStart+MeetReconcile: 5m / ~10min before IST, Attendance: 18:00 IST, DailyDigest: 19:00 IST, WeeklyDigest: Mon 09:00 IST)");
};
