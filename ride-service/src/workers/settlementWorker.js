const SettlementService = require("../services/settlement.service");

const POLL_INTERVAL_MS = 5000;

let pollTimer = null;
let quickWakeTimer = null;
let isRunning = false;

async function runDueRetries() {
    if (isRunning) return;
    isRunning = true;
    try {
        await SettlementService.processDueAutomaticRetries({ limit: 10 });
    } catch (err) {
        console.warn("Settlement retry worker poll error:", err.message);
    } finally {
        isRunning = false;
    }
}

function scheduleSoon(delayMs = 5000) {
    if (!pollTimer) return;
    if (quickWakeTimer) return;
    quickWakeTimer = setTimeout(() => {
        quickWakeTimer = null;
        void runDueRetries();
    }, Math.max(250, Number(delayMs) || 5000));
    if (typeof quickWakeTimer.unref === "function") {
        quickWakeTimer.unref();
    }
}

function start() {
    if (pollTimer) return;
    SettlementService.setRetryScheduler(scheduleSoon);
    pollTimer = setInterval(() => {
        void runDueRetries();
    }, POLL_INTERVAL_MS);
    if (typeof pollTimer.unref === "function") {
        pollTimer.unref();
    }
    // Recover any due retries immediately after container restart
    void runDueRetries();
}

function stop() {
    SettlementService.setRetryScheduler(null);
    if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
    }
    if (quickWakeTimer) {
        clearTimeout(quickWakeTimer);
        quickWakeTimer = null;
    }
}

module.exports = {
    start,
    stop,
    runDueRetries,
    scheduleSoon
};
