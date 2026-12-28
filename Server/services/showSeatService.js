const mongoose = require("mongoose");
const screenRepository = require("../repositories/screenRepository");
const seatRepository = require("../repositories/seatRepository");
const showSeatRepository = require("../repositories/showSeatRepository");
const Show = require("../models/showSchema");
const ShowSeat = require("../models/showSeatSchema");
const AppError = require("../utils/AppError");
const { timeShowStage } = require("../utils/showCreationTiming");
const {
    calculateShowSeatLockExpiresAt,
    generateShowSeatLockToken,
} = require("../utils/showSeatLock");

const { SHOW_SEAT_STATUS } = ShowSeat;

const SHOW_SEAT_AUDIT_CLASSIFICATION = Object.freeze({
    READY: "READY",
    ALREADY_INITIALIZED: "ALREADY_INITIALIZED",
    INCOMPLETE_SCREEN_LAYOUT: "INCOMPLETE_SCREEN_LAYOUT",
    NO_ACTIVE_SEATS: "NO_ACTIVE_SEATS",
    LEGACY_BOOKED_SEAT_MISMATCH: "LEGACY_BOOKED_SEAT_MISMATCH",
    DUPLICATE_BOOKED_SEAT_LABEL: "DUPLICATE_BOOKED_SEAT_LABEL",
    INACTIVE_BOOKED_SEAT: "INACTIVE_BOOKED_SEAT",
    OTHER_ERROR: "OTHER_ERROR",
});

const SHOW_SEAT_LAYOUT_STATUS = Object.freeze({
    INITIALIZED: "INITIALIZED",
    LEGACY: "LEGACY",
});

const BOOKING_SEAT_VALIDATION_MODE = Object.freeze({
    INITIALIZED: "INITIALIZED",
    LEGACY: "LEGACY",
});

const SHOW_SEAT_RESPONSE_STATUSES = new Set(Object.values(SHOW_SEAT_STATUS));

const normalizeSeatLabel = (value) => (
    typeof value === "string" ? value.trim().toUpperCase() : ""
);

const asIdString = (value) => {
    if (!value) {
        return null;
    }

    const id = value._id || value;
    return id.toString();
};

const ensureValidObjectId = (id, code = "INVALID_SHOW_ID") => {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
        throw new AppError("Invalid show identifier", 400, code);
    }
};

const ensureUserId = (userId) => {
    if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
        throw new AppError("Authenticated user is required", 401, "AUTHENTICATION_REQUIRED");
    }
};

const ensureLockToken = (lockToken) => {
    if (typeof lockToken !== "string" || !lockToken.trim()) {
        throw new AppError("Lock token is required", 400, "LOCK_TOKEN_REQUIRED");
    }

    return lockToken.trim();
};

const rowLabelToNumber = (row) => {
    const label = normalizeSeatLabel(row);
    if (!/^[A-Z]+$/.test(label)) {
        return Number.MAX_SAFE_INTEGER;
    }

    return [...label].reduce((total, char) => (
        total * 26 + char.charCodeAt(0) - 64
    ), 0);
};

const createBaseResult = (show) => ({
    classification: SHOW_SEAT_AUDIT_CLASSIFICATION.OTHER_ERROR,
    showId: asIdString(show),
    screenId: asIdString(show?.screen),
    screenCapacity: null,
    activeSeatCount: 0,
    legacyBookedSeatCount: Array.isArray(show?.bookedSeats) ? show.bookedSeats.length : 0,
    existingShowSeatCount: 0,
    expectedShowSeatCount: 0,
    mismatchLabels: [],
    duplicateLabels: [],
    inactiveBookedLabels: [],
    proposedWriteCount: 0,
    warnings: [],
});

const isExpiredLock = (showSeat, now = new Date()) => (
    showSeat?.status === SHOW_SEAT_STATUS.LOCKED
    && showSeat.lockExpiresAt
    && new Date(showSeat.lockExpiresAt).getTime() <= new Date(now).getTime()
);

const getEffectiveShowSeatStatus = (showSeat, now = new Date()) => {
    if (isExpiredLock(showSeat, now)) {
        return SHOW_SEAT_STATUS.AVAILABLE;
    }

    return SHOW_SEAT_RESPONSE_STATUSES.has(showSeat?.status)
        ? showSeat.status
        : SHOW_SEAT_STATUS.AVAILABLE;
};

const sortSeats = (seats) => [...seats].sort((left, right) => {
    const leftRowOrder = rowLabelToNumber(left.row);
    const rightRowOrder = rowLabelToNumber(right.row);
    const rowComparison = leftRowOrder - rightRowOrder
        || String(left.row).localeCompare(String(right.row));
    if (rowComparison !== 0) {
        return rowComparison;
    }

    if (left.column !== right.column) {
        return left.column - right.column;
    }

    return String(left.seatNumber).localeCompare(String(right.seatNumber));
});

const sanitizeShowSeatForAvailability = (showSeat, now = new Date()) => {
    const effectiveStatus = getEffectiveShowSeatStatus(showSeat, now);

    return {
        showSeatId: asIdString(showSeat),
        seatId: asIdString(showSeat.seat),
        seatNumber: showSeat.seatNumber,
        row: showSeat.row,
        column: showSeat.column,
        seatType: showSeat.seatType,
        status: effectiveStatus === SHOW_SEAT_STATUS.LOCKED
            ? SHOW_SEAT_STATUS.BOOKED
            : effectiveStatus,
    };
};

const getScreenLabel = (screen) => {
    if (!screen) {
        return null;
    }

    if (screen.name) {
        return screen.name;
    }

    return screen.screenNumber ? `Screen ${screen.screenNumber}` : null;
};

const indexSeatsByLabel = (seats) => seats.reduce((index, seat) => {
    const label = normalizeSeatLabel(seat.seatNumber);
    if (label) {
        index.set(label, seat);
    }
    return index;
}, new Map());

const createSeatConflictError = ({
    unavailableSeats,
    availableSeats,
    allBookedSeats,
    message = "Some seats were already booked. Please choose different seats.",
    code = "SEAT_ALREADY_BOOKED",
}) => {
    const error = new AppError(message, 409, code);
    error.details = {
        availableSeats,
        unavailableSeats,
        allBookedSeats,
    };
    return error;
};

const normalizeSeatSelection = (seats) => {
    if (!Array.isArray(seats) || seats.length === 0) {
        throw new AppError("Seats array is required", 400, "INVALID_SEAT_SELECTION");
    }

    const normalizedSeats = seats.map(normalizeSeatLabel);

    if (
        normalizedSeats.some((seat) => !seat || seat.length > 20)
        || seats.some((seat) => typeof seat !== "string")
    ) {
        throw new AppError("Seats array is required", 400, "INVALID_SEAT_SELECTION");
    }

    if (new Set(normalizedSeats).size !== normalizedSeats.length) {
        throw new AppError("Duplicate seats are not allowed", 400, "DUPLICATE_SEAT_SELECTION");
    }

    return normalizedSeats;
};

const getNormalizedBookedSeats = (show) => (
    Array.isArray(show?.bookedSeats)
        ? show.bookedSeats.map(normalizeSeatLabel).filter(Boolean)
        : []
);

const getShowSeatCapacity = (show) => Number(show?.screen?.capacity ?? show?.totalSeats ?? 0);

const loadShowSeatBackedShow = async (showId, options = {}) => {
    ensureValidObjectId(showId);

    const show = await Show.findById(showId)
        .select("_id screen totalSeats")
        .populate("screen", "name screenNumber capacity theatre isActive");

    if (!show) {
        throw new AppError("Show not found", 404, "SHOW_NOT_FOUND");
    }

    if (!show.screen) {
        throw new AppError(
            "ShowSeat inventory is not ready for this show",
            409,
            "SHOWSEAT_INVENTORY_NOT_READY"
        );
    }

    const capacity = getShowSeatCapacity(show);
    const showSeatCount = await showSeatRepository.countByShow(show._id, options);

    if (showSeatCount !== capacity) {
        throw new AppError(
            "ShowSeat inventory is not ready for this show",
            409,
            "SHOWSEAT_INVENTORY_NOT_READY"
        );
    }

    return { show, capacity };
};

const getShowSeatsBySelection = async (showId, seatNumbers, options = {}) => {
    const showSeats = await showSeatRepository.findByShowAndSeatNumbers(showId, seatNumbers, options);
    const showSeatsByLabel = indexSeatsByLabel(showSeats);
    const missingSeats = seatNumbers.filter((seatNumber) => !showSeatsByLabel.has(seatNumber));

    if (missingSeats.length > 0 || showSeats.length !== seatNumbers.length) {
        const error = new AppError("Selected seats are not available for this show", 409, "SEAT_UNAVAILABLE");
        error.details = { unavailableSeats: missingSeats };
        throw error;
    }

    return { showSeats, showSeatsByLabel };
};

const sameObjectId = (left, right) => asIdString(left) === asIdString(right);

const isActiveLock = (showSeat, now = new Date()) => (
    showSeat?.status === SHOW_SEAT_STATUS.LOCKED
    && showSeat.lockExpiresAt
    && new Date(showSeat.lockExpiresAt).getTime() > new Date(now).getTime()
);

const isOwnedLock = (showSeat, userId, lockToken) => (
    showSeat?.status === SHOW_SEAT_STATUS.LOCKED
    && sameObjectId(showSeat.lockOwner, userId)
    && showSeat.lockToken === lockToken
);

const createLockConflict = (message, code, unavailableSeats = []) => {
    const error = new AppError(message, code === "SEAT_LOCK_NOT_OWNED" ? 403 : 409, code);
    error.details = { unavailableSeats };
    return error;
};

const assertSeatsAreLockable = (showSeatsByLabel, seatNumbers, now) => {
    const bookedSeats = seatNumbers.filter((seatNumber) => (
        showSeatsByLabel.get(seatNumber)?.status === SHOW_SEAT_STATUS.BOOKED
    ));

    if (bookedSeats.length > 0) {
        throw createLockConflict("Some seats were already booked. Please choose different seats.", "SEAT_ALREADY_BOOKED", bookedSeats);
    }

    const activelyLockedSeats = seatNumbers.filter((seatNumber) => {
        const showSeat = showSeatsByLabel.get(seatNumber);
        return showSeat?.status === SHOW_SEAT_STATUS.LOCKED && !isExpiredLock(showSeat, now);
    });

    if (activelyLockedSeats.length > 0) {
        throw createLockConflict("Some seats are temporarily unavailable. Please choose different seats.", "SEAT_ALREADY_LOCKED", activelyLockedSeats);
    }
};

const assertOwnedActiveLock = (showSeatsByLabel, seatNumbers, userId, lockToken, now) => {
    const bookedSeats = [];
    const expiredSeats = [];
    const notOwnedSeats = [];

    seatNumbers.forEach((seatNumber) => {
        const showSeat = showSeatsByLabel.get(seatNumber);

        if (showSeat?.status === SHOW_SEAT_STATUS.BOOKED) {
            bookedSeats.push(seatNumber);
            return;
        }

        if (!isOwnedLock(showSeat, userId, lockToken)) {
            notOwnedSeats.push(seatNumber);
            return;
        }

        if (!isActiveLock(showSeat, now)) {
            expiredSeats.push(seatNumber);
        }
    });

    if (bookedSeats.length > 0) {
        throw createLockConflict("Some seats were already booked. Please choose different seats.", "SEAT_ALREADY_BOOKED", bookedSeats);
    }

    if (notOwnedSeats.length > 0) {
        throw createLockConflict("Seat lock is not owned by the authenticated user", "SEAT_LOCK_NOT_OWNED", notOwnedSeats);
    }

    if (expiredSeats.length > 0) {
        throw createLockConflict("Seat lock has expired", "SEAT_LOCK_EXPIRED", expiredSeats);
    }
};

const assertReleaseAllowed = (showSeatsByLabel, seatNumbers, userId, lockToken) => {
    const bookedSeats = [];
    const foreignLockedSeats = [];
    const ownLockedSeats = [];

    seatNumbers.forEach((seatNumber) => {
        const showSeat = showSeatsByLabel.get(seatNumber);

        if (showSeat?.status === SHOW_SEAT_STATUS.BOOKED) {
            bookedSeats.push(seatNumber);
            return;
        }

        if (showSeat?.status === SHOW_SEAT_STATUS.LOCKED) {
            if (isOwnedLock(showSeat, userId, lockToken)) {
                ownLockedSeats.push(seatNumber);
                return;
            }

            foreignLockedSeats.push(seatNumber);
        }
    });

    if (bookedSeats.length > 0) {
        throw createLockConflict("Booked seats cannot be released", "SEAT_ALREADY_BOOKED", bookedSeats);
    }

    if (foreignLockedSeats.length > 0) {
        throw createLockConflict("Seat lock is not owned by the authenticated user", "SEAT_LOCK_NOT_OWNED", foreignLockedSeats);
    }

    return ownLockedSeats;
};

const buildLockResponse = ({ showId, seats, lockToken, lockExpiresAt, released = undefined }) => {
    const data = {
        showId: asIdString(showId),
        seats,
        lockToken,
        lockExpiresAt: lockExpiresAt ? new Date(lockExpiresAt).toISOString() : null,
    };

    if (released !== undefined) {
        data.released = released;
    }

    return data;
};

const translateRepositoryLockError = (error, code = "SEAT_LOCK_CONFLICT") => {
    if (error?.code === "SEAT_LOCK_CONFLICT") {
        const conflict = new AppError("Unable to lock every requested seat", 409, code);
        conflict.details = error.details;
        return conflict;
    }

    return error;
};

const translatePostPaymentLockError = (error) => {
    if (!error?.code) {
        return error;
    }

    if (error.code === "SEAT_LOCK_EXPIRED") {
        const expired = new AppError(
            "Payment was captured, but the seat lock expired before booking could be completed. Please contact support.",
            409,
            "PAYMENT_CAPTURED_SEAT_LOCK_EXPIRED"
        );
        expired.details = error.details;
        return expired;
    }

    if (
        error.code === "SEAT_LOCK_NOT_OWNED"
        || error.code === "SEAT_ALREADY_BOOKED"
        || error.code === "SHOWSEAT_SEAT_NOT_FOUND"
        || error.code === "SEAT_LOCK_CONFLICT"
    ) {
        const invalid = new AppError(
            "Payment was captured, but the selected seat lock is no longer valid. Please contact support.",
            409,
            "PAYMENT_CAPTURED_SEAT_LOCK_INVALID"
        );
        invalid.details = error.details;
        return invalid;
    }

    return error;
};

const resolveBookingSeatValidationMode = async (show, options = {}) => {
    if (!show?.screen) {
        return {
            mode: BOOKING_SEAT_VALIDATION_MODE.LEGACY,
            capacity: Number(show?.totalSeats || 0),
        };
    }

    const capacity = getShowSeatCapacity(show);
    const showSeatCount = await showSeatRepository.countByShow(show._id, options);

    if (showSeatCount !== capacity) {
        throw new AppError(
            "ShowSeat inventory is not ready for this show",
            409,
            "SHOWSEAT_INVENTORY_NOT_READY"
        );
    }

    return {
        mode: BOOKING_SEAT_VALIDATION_MODE.INITIALIZED,
        capacity,
    };
};

const validateLockedBookingSeatSelection = async (show, seats, options = {}) => {
    const {
        userId,
        lockToken,
        paymentCaptured = false,
        now: suppliedNow,
        ...queryOptions
    } = options;
    const normalizedSeats = normalizeSeatSelection(seats);
    const validationMode = await resolveBookingSeatValidationMode(show, queryOptions);

    if (validationMode.mode === BOOKING_SEAT_VALIDATION_MODE.LEGACY) {
        return validateBookingSeatSelection(show, normalizedSeats, queryOptions);
    }

    ensureUserId(userId);
    const normalizedLockToken = ensureLockToken(lockToken);
    const now = suppliedNow || new Date();
    const bookedSeatLabels = getNormalizedBookedSeats(show);

    try {
        const { showSeats, showSeatsByLabel } = await getShowSeatsBySelection(
            show._id,
            normalizedSeats,
            queryOptions
        );

        assertOwnedActiveLock(showSeatsByLabel, normalizedSeats, userId, normalizedLockToken, now);

        return {
            mode: validationMode.mode,
            seats: normalizedSeats,
            showSeats,
            availableSeats: normalizedSeats,
            unavailableSeats: [],
            allBookedSeats: bookedSeatLabels,
        };
    } catch (error) {
        throw paymentCaptured ? translatePostPaymentLockError(error) : error;
    }
};

const validateBookingSeatSelection = async (show, seats, options = {}) => {
    const normalizedSeats = normalizeSeatSelection(seats);
    const bookedSeatLabels = getNormalizedBookedSeats(show);
    const bookedSeatSet = new Set(bookedSeatLabels);
    const legacyUnavailableSeats = normalizedSeats.filter((seat) => bookedSeatSet.has(seat));
    const validationMode = await resolveBookingSeatValidationMode(show, options);

    if (validationMode.mode === BOOKING_SEAT_VALIDATION_MODE.LEGACY) {
        if (legacyUnavailableSeats.length > 0) {
            throw createSeatConflictError({
                unavailableSeats: legacyUnavailableSeats,
                availableSeats: normalizedSeats.filter((seat) => !bookedSeatSet.has(seat)),
                allBookedSeats: bookedSeatLabels,
                message: `Seats ${legacyUnavailableSeats.join(", ")} are no longer available`,
            });
        }

        return {
            mode: validationMode.mode,
            seats: normalizedSeats,
            availableSeats: normalizedSeats,
            unavailableSeats: [],
            allBookedSeats: bookedSeatLabels,
        };
    }

    const showSeats = await showSeatRepository.findByShowAndSeatNumbers(show._id, normalizedSeats, options);
    const showSeatsByLabel = indexSeatsByLabel(showSeats);
    const missingSeats = normalizedSeats.filter((seat) => !showSeatsByLabel.has(seat));

    if (missingSeats.length > 0 || showSeats.length !== normalizedSeats.length) {
        throw createSeatConflictError({
            unavailableSeats: missingSeats,
            availableSeats: normalizedSeats.filter((seat) => !missingSeats.includes(seat)),
            allBookedSeats: bookedSeatLabels,
            message: "Selected seats are not available for this show",
            code: "SHOWSEAT_SEAT_NOT_FOUND",
        });
    }

    const now = new Date();
    const showSeatUnavailableSeats = normalizedSeats.filter((seat) => (
        getEffectiveShowSeatStatus(showSeatsByLabel.get(seat), now) !== SHOW_SEAT_STATUS.AVAILABLE
    ));
    const unavailableSeats = [...new Set([...legacyUnavailableSeats, ...showSeatUnavailableSeats])];

    if (unavailableSeats.length > 0) {
        throw createSeatConflictError({
            unavailableSeats,
            availableSeats: normalizedSeats.filter((seat) => !unavailableSeats.includes(seat)),
            allBookedSeats: bookedSeatLabels,
        });
    }

    return {
        mode: validationMode.mode,
        seats: normalizedSeats,
        showSeats,
        availableSeats: normalizedSeats,
        unavailableSeats: [],
        allBookedSeats: bookedSeatLabels,
    };
};

const acquireSeatLock = async ({ showId, seats, userId }) => {
    ensureUserId(userId);
    const normalizedSeats = normalizeSeatSelection(seats);
    const { show } = await loadShowSeatBackedShow(showId);
    const now = new Date();
    const lockExpiresAt = calculateShowSeatLockExpiresAt(now);
    const lockToken = generateShowSeatLockToken();
    const { showSeatsByLabel } = await getShowSeatsBySelection(show._id, normalizedSeats);

    assertSeatsAreLockable(showSeatsByLabel, normalizedSeats, now);

    try {
        await showSeatRepository.acquireLocks({
            showId: show._id,
            seatNumbers: normalizedSeats,
            userId,
            lockToken,
            now,
            lockExpiresAt,
        });
    } catch (error) {
        throw translateRepositoryLockError(error);
    }

    return buildLockResponse({
        showId: show._id,
        seats: normalizedSeats,
        lockToken,
        lockExpiresAt,
    });
};

const refreshSeatLock = async ({ showId, seats, userId, lockToken }) => {
    ensureUserId(userId);
    const normalizedLockToken = ensureLockToken(lockToken);
    const normalizedSeats = normalizeSeatSelection(seats);
    const { show } = await loadShowSeatBackedShow(showId);
    const now = new Date();
    const lockExpiresAt = calculateShowSeatLockExpiresAt(now);
    const { showSeatsByLabel } = await getShowSeatsBySelection(show._id, normalizedSeats);

    assertOwnedActiveLock(showSeatsByLabel, normalizedSeats, userId, normalizedLockToken, now);

    try {
        await showSeatRepository.refreshLocks({
            showId: show._id,
            seatNumbers: normalizedSeats,
            userId,
            lockToken: normalizedLockToken,
            now,
            lockExpiresAt,
        });
    } catch (error) {
        throw translateRepositoryLockError(error, "SEAT_LOCK_NOT_OWNED");
    }

    return buildLockResponse({
        showId: show._id,
        seats: normalizedSeats,
        lockToken: normalizedLockToken,
        lockExpiresAt,
    });
};

const releaseSeatLock = async ({ showId, seats, userId, lockToken }) => {
    ensureUserId(userId);
    const normalizedLockToken = ensureLockToken(lockToken);
    const normalizedSeats = normalizeSeatSelection(seats);
    const { show } = await loadShowSeatBackedShow(showId);
    const { showSeatsByLabel } = await getShowSeatsBySelection(show._id, normalizedSeats);
    const ownLockedSeats = assertReleaseAllowed(showSeatsByLabel, normalizedSeats, userId, normalizedLockToken);

    if (ownLockedSeats.length > 0) {
        await showSeatRepository.releaseLocks({
            showId: show._id,
            seatNumbers: normalizedSeats,
            userId,
            lockToken: normalizedLockToken,
        });
    }

    return buildLockResponse({
        showId: show._id,
        seats: normalizedSeats,
        lockToken: normalizedLockToken,
        lockExpiresAt: null,
        released: ownLockedSeats.length > 0,
    });
};

const markSeatsBookedForBooking = async ({ showId, seatNumbers, bookingId, bookedAt }, options = {}) => {
    const result = await showSeatRepository.markSeatsBooked({
        showId,
        seatNumbers,
        bookingId,
        bookedAt,
    }, options);

    const modifiedCount = result.modifiedCount ?? result.nModified ?? 0;

    if (modifiedCount !== seatNumbers.length) {
        throw createSeatConflictError({
            unavailableSeats: seatNumbers,
            availableSeats: [],
            allBookedSeats: [],
        });
    }

    return result;
};

const markLockedSeatsBookedForBooking = async ({
    showId,
    seatNumbers,
    userId,
    lockToken,
    bookingId,
    bookedAt,
    now = new Date(),
}, options = {}) => {
    ensureUserId(userId);
    const normalizedLockToken = ensureLockToken(lockToken);
    const normalizedSeatNumbers = normalizeSeatSelection(seatNumbers);
    const result = await showSeatRepository.markOwnedLocksBooked({
        showId,
        seatNumbers: normalizedSeatNumbers,
        userId,
        lockToken: normalizedLockToken,
        bookingId,
        bookedAt,
        now,
    }, options);

    const modifiedCount = result.modifiedCount ?? result.nModified ?? 0;

    if (modifiedCount !== normalizedSeatNumbers.length) {
        const error = new AppError(
            "Payment was captured, but the selected seat lock is no longer valid. Please contact support.",
            409,
            "PAYMENT_CAPTURED_SEAT_LOCK_INVALID"
        );
        error.details = { unavailableSeats: normalizedSeatNumbers };
        throw error;
    }

    return result;
};

const classifyLegacyBookedSeats = ({ bookedSeats = [], activeSeats, inactiveSeats }) => {
    const activeByLabel = indexSeatsByLabel(activeSeats);
    const inactiveByLabel = indexSeatsByLabel(inactiveSeats);
    const seenLabels = new Set();
    const bookedSeatLabels = new Set();
    const duplicateLabels = [];
    const mismatchLabels = [];
    const inactiveBookedLabels = [];

    bookedSeats.forEach((originalLabel) => {
        const normalizedLabel = normalizeSeatLabel(originalLabel);

        if (!normalizedLabel) {
            mismatchLabels.push(originalLabel);
            return;
        }

        if (seenLabels.has(normalizedLabel)) {
            duplicateLabels.push(originalLabel);
            return;
        }

        seenLabels.add(normalizedLabel);

        if (activeByLabel.has(normalizedLabel)) {
            bookedSeatLabels.add(normalizedLabel);
            return;
        }

        if (inactiveByLabel.has(normalizedLabel)) {
            inactiveBookedLabels.push(originalLabel);
            return;
        }

        mismatchLabels.push(originalLabel);
    });

    return {
        bookedSeatLabels,
        duplicateLabels,
        mismatchLabels,
        inactiveBookedLabels,
    };
};

const withClassification = (result, classification, extra = {}) => ({
    ...result,
    ...extra,
    classification,
});

const auditShowSeatInitialization = async (show, options = {}) => {
    const result = createBaseResult(show);

    try {
        if (!show?._id || !show?.screen) {
            return withClassification(result, SHOW_SEAT_AUDIT_CLASSIFICATION.INCOMPLETE_SCREEN_LAYOUT, {
                warnings: [...result.warnings, "Show does not reference a Screen."],
            });
        }

        const screenId = asIdString(show.screen);
        const existingShowSeatCount = await showSeatRepository.countByShow(show._id, options);
        const screen = await screenRepository.findById(screenId, options);

        const withExistingCount = {
            ...result,
            screenId,
            existingShowSeatCount,
        };

        if (!screen || !screen.isActive) {
            return withClassification(withExistingCount, SHOW_SEAT_AUDIT_CLASSIFICATION.INCOMPLETE_SCREEN_LAYOUT, {
                warnings: [
                    ...withExistingCount.warnings,
                    screen ? "Screen is inactive." : "Screen was not found.",
                ],
            });
        }

        const seats = await seatRepository.findByScreen(screenId, options);
        const activeSeats = sortSeats(seats.filter((seat) => seat.isActive));
        const inactiveSeats = seats.filter((seat) => !seat.isActive);
        const activeSeatCount = activeSeats.length;
        const expectedShowSeatCount = activeSeatCount;
        const screenResult = {
            ...withExistingCount,
            screenCapacity: screen.capacity,
            activeSeatCount,
            expectedShowSeatCount,
        };

        if (existingShowSeatCount > 0) {
            const warnings = [...screenResult.warnings];
            if (existingShowSeatCount !== expectedShowSeatCount) {
                warnings.push(
                    `Existing ShowSeat count ${existingShowSeatCount} does not match expected active Seat count ${expectedShowSeatCount}.`
                );
            }

            return withClassification(screenResult, SHOW_SEAT_AUDIT_CLASSIFICATION.ALREADY_INITIALIZED, {
                warnings,
            });
        }

        if (activeSeatCount === 0) {
            return withClassification(screenResult, SHOW_SEAT_AUDIT_CLASSIFICATION.NO_ACTIVE_SEATS, {
                warnings: [...screenResult.warnings, "Screen has no active Seats."],
            });
        }

        if (activeSeatCount !== screen.capacity) {
            return withClassification(screenResult, SHOW_SEAT_AUDIT_CLASSIFICATION.INCOMPLETE_SCREEN_LAYOUT, {
                warnings: [
                    ...screenResult.warnings,
                    `Active Seat count ${activeSeatCount} does not match Screen capacity ${screen.capacity}.`,
                ],
            });
        }

        const legacyResult = classifyLegacyBookedSeats({
            bookedSeats: show.bookedSeats || [],
            activeSeats,
            inactiveSeats,
        });

        const mappedResult = {
            ...screenResult,
            ...legacyResult,
            activeSeats,
            proposedWriteCount: activeSeatCount,
        };

        if (legacyResult.duplicateLabels.length > 0) {
            return withClassification(mappedResult, SHOW_SEAT_AUDIT_CLASSIFICATION.DUPLICATE_BOOKED_SEAT_LABEL);
        }

        if (legacyResult.inactiveBookedLabels.length > 0) {
            return withClassification(mappedResult, SHOW_SEAT_AUDIT_CLASSIFICATION.INACTIVE_BOOKED_SEAT);
        }

        if (legacyResult.mismatchLabels.length > 0) {
            return withClassification(mappedResult, SHOW_SEAT_AUDIT_CLASSIFICATION.LEGACY_BOOKED_SEAT_MISMATCH);
        }

        return withClassification(mappedResult, SHOW_SEAT_AUDIT_CLASSIFICATION.READY);
    } catch (error) {
        return withClassification(result, SHOW_SEAT_AUDIT_CLASSIFICATION.OTHER_ERROR, {
            warnings: [...result.warnings, error.message],
            error,
        });
    }
};

const buildShowSeatPayloads = (auditResult) => {
    if (auditResult.classification !== SHOW_SEAT_AUDIT_CLASSIFICATION.READY) {
        return [];
    }

    const bookedSeatLabels = auditResult.bookedSeatLabels || new Set();

    return sortSeats(auditResult.activeSeats || []).map((seat) => {
        const normalizedLabel = normalizeSeatLabel(seat.seatNumber);
        const isBooked = bookedSeatLabels.has(normalizedLabel);

        return {
            show: auditResult.showId,
            seat: seat._id,
            seatNumber: seat.seatNumber,
            row: seat.row,
            column: seat.column,
            seatType: seat.seatType,
            status: isBooked ? SHOW_SEAT_STATUS.BOOKED : SHOW_SEAT_STATUS.AVAILABLE,
            bookedAt: null,
            booking: null,
        };
    });
};

const persistAuditedShowSeats = async (show, auditResult, options, timing) => {
    if (auditResult.classification !== SHOW_SEAT_AUDIT_CLASSIFICATION.READY) {
        return {
            ...auditResult,
            initialized: false,
            insertedCount: 0,
        };
    }

    const payloads = await timeShowStage(timing, "showSeatPreparation", () => buildShowSeatPayloads(auditResult));

    try {
        await timeShowStage(timing, "showSeatInsertMany", () => showSeatRepository.insertMany(payloads, options));
    } catch (error) {
        return withClassification(auditResult, SHOW_SEAT_AUDIT_CLASSIFICATION.OTHER_ERROR, {
            initialized: false,
            insertedCount: 0,
            warnings: [
                ...auditResult.warnings,
                `ShowSeat initialization failed for Show ${auditResult.showId}: ${error.message}`,
            ],
            error,
        });
    }

    const persistedCount = await timeShowStage(timing, "showSeatCountVerification",
        () => showSeatRepository.countByShow(show._id, options));

    if (persistedCount !== auditResult.expectedShowSeatCount) {
        return withClassification(auditResult, SHOW_SEAT_AUDIT_CLASSIFICATION.OTHER_ERROR, {
            initialized: false,
            insertedCount: payloads.length,
            persistedCount,
            warnings: [
                ...auditResult.warnings,
                `Persisted ShowSeat count ${persistedCount} does not match expected count ${auditResult.expectedShowSeatCount}.`,
            ],
        });
    }

    return {
        ...auditResult,
        initialized: true,
        insertedCount: payloads.length,
        persistedCount,
    };
};

const initializeShowSeats = async (show, options = {}, timing) => {
    const auditResult = await timeShowStage(timing, "initializationAudit",
        () => auditShowSeatInitialization(show, options));
    return persistAuditedShowSeats(show, auditResult, options, timing);
};

const assertScreenLayoutReady = (auditResult) => {
    const classification = auditResult.classification;
    const classifications = SHOW_SEAT_AUDIT_CLASSIFICATION;

    if (classification === classifications.READY) {
        return auditResult;
    }

    if (classification === classifications.NO_ACTIVE_SEATS) {
        throw new AppError("Screen has no active Seats", 409, "SCREEN_HAS_NO_ACTIVE_SEATS");
    }

    if (classification === classifications.INCOMPLETE_SCREEN_LAYOUT) {
        throw new AppError("Screen Seat layout is incomplete", 409, "SCREEN_LAYOUT_INCOMPLETE");
    }

    if (classification === classifications.ALREADY_INITIALIZED) {
        throw new AppError("ShowSeat inventory already exists for this Show", 409, "SHOWSEAT_ALREADY_INITIALIZED");
    }

    throw new AppError("ShowSeat inventory could not be initialized", 500, "SHOWSEAT_INITIALIZATION_FAILED");
};

const saveShowWithInventory = async (show, session, timing) => {
    if (!session?.inTransaction()) {
        throw new AppError("Show inventory creation requires an active transaction", 500, "SHOW_TRANSACTION_REQUIRED");
    }

    const options = { session };
    const auditResult = await timeShowStage(timing, "layoutPreflight",
        () => auditShowSeatInitialization(show, options));
    assertScreenLayoutReady(auditResult);
    await timeShowStage(timing, "showSave", () => show.save(options));

    if (asIdString(show) !== auditResult.showId || asIdString(show.screen) !== auditResult.screenId
        || show.totalSeats !== auditResult.screenCapacity || show.bookedSeats.length !== 0) {
        throw new AppError("Show changed after layout validation", 500, "SHOWSEAT_INITIALIZATION_FAILED");
    }
    return persistAuditedShowSeats(show, auditResult, options, timing);
};

const getShowSeatAvailability = async (showId) => {
    ensureValidObjectId(showId);

    const show = await Show.findById(showId)
        .select("_id screen totalSeats")
        .populate("screen", "name screenNumber capacity theatre isActive");

    if (!show) {
        throw new AppError("Show not found", 404, "SHOW_NOT_FOUND");
    }

    if (!show.screen) {
        return {
            showId: asIdString(show),
            screenId: null,
            screenName: null,
            screenNumber: null,
            capacity: show.totalSeats || 0,
            layoutStatus: SHOW_SEAT_LAYOUT_STATUS.LEGACY,
            seats: [],
        };
    }

    const capacity = Number(show.screen.capacity ?? show.totalSeats ?? 0);
    const now = new Date();
    const showSeats = await showSeatRepository.findAvailabilityByShow(show._id, { now });

    if (showSeats.length !== capacity) {
        throw new AppError(
            "ShowSeat inventory is not ready for this show",
            409,
            "SHOWSEAT_INVENTORY_NOT_READY"
        );
    }

    return {
        showId: asIdString(show),
        screenId: asIdString(show.screen),
        screenName: getScreenLabel(show.screen),
        screenNumber: show.screen.screenNumber ?? null,
        capacity,
        layoutStatus: SHOW_SEAT_LAYOUT_STATUS.INITIALIZED,
        seats: sortSeats(showSeats).map((showSeat) => sanitizeShowSeatForAvailability(showSeat, now)),
    };
};

module.exports = {
    BOOKING_SEAT_VALIDATION_MODE,
    SHOW_SEAT_AUDIT_CLASSIFICATION,
    SHOW_SEAT_LAYOUT_STATUS,
    auditShowSeatInitialization,
    buildShowSeatPayloads,
    acquireSeatLock,
    getShowSeatAvailability,
    initializeShowSeats,
    markLockedSeatsBookedForBooking,
    markSeatsBookedForBooking,
    normalizeSeatLabel,
    normalizeSeatSelection,
    refreshSeatLock,
    releaseSeatLock,
    saveShowWithInventory,
    validateLockedBookingSeatSelection,
    validateBookingSeatSelection,
};
