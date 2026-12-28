const { performance } = require("node:perf_hooks");

const createShowCreationTiming = (requestId) => {
    if (process.env.SHOW_CREATION_TIMING !== "true") return undefined;

    const started = performance.now();
    const stagesMs = {};
    let attempts = 0;

    return {
        measure(stage) {
            const start = performance.now();
            return () => {
                stagesMs[stage] = (stagesMs[stage] || 0) + (performance.now() - start);
            };
        },
        async time(stage, operation) {
            const finish = this.measure(stage);
            try {
                return await operation();
            } finally {
                finish();
            }
        },
        attempt() {
            attempts += 1;
        },
        report(statusCode, showId) {
            try {
                console.info(JSON.stringify({
                    event: "show_creation_timing",
                    requestId,
                    showId,
                    statusCode,
                    requestMs: performance.now() - started,
                    transactionCallbackAttempts: attempts,
                    stagesMs,
                }));
            } catch {
                // Telemetry must not interfere with the outcome of creation.
            }
        },
    };
};

const timeShowStage = (timing, stage, operation) => (
    timing ? timing.time(stage, operation) : operation()
);

module.exports = { createShowCreationTiming, timeShowStage };
