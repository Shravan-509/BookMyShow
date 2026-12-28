const AppError = require("./AppError");

const SHOW_SLOT_INDEX = "uniq_physical_show_slot";
const SHOW_SLOT_KEY = { screen: 1, date: 1, time: 1 };
const SHOW_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const SHOW_DATE = /^\d{4}-\d{2}-\d{2}(?:T00:00:00(?:\.000)?Z)?$/;

const canonicalShowDate = (value) => {
    const day = value instanceof Date && Number.isFinite(value.getTime())
        ? value.toISOString()
        : value;
    if (typeof day === "string" && day === day.trim() && SHOW_DATE.test(day)) {
        const calendarDay = day.slice(0, 10);
        const date = new Date(`${calendarDay}T00:00:00.000Z`);
        if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === calendarDay) {
            return date;
        }
    }
    throw new AppError("Show date must be a valid calendar date (YYYY-MM-DD)", 400, "INVALID_SHOW_DATE");
};

const canonicalShowTime = (value) => {
    if (typeof value === "string" && value.length === 5 && SHOW_TIME.test(value)) return value;
    throw new AppError("Show time must use 24-hour HH:mm format", 400, "INVALID_SHOW_TIME");
};

const mapShowSlotConflict = (error) => {
    if (error?.code !== 11000) return error;
    const index = error.indexName || /\bindex: (\S+) dup key:/.exec(error.message || "")?.[1];
    const pattern = error.keyPattern;
    const matchesPattern = pattern && Object.keys(pattern).length === 3
        && Object.entries(SHOW_SLOT_KEY).every(([key, direction]) => pattern[key] === direction);
    if (index ? index !== SHOW_SLOT_INDEX : !matchesPattern) return error;
    return new AppError("This screen already has a show at the selected date and time.", 409, "SHOW_SLOT_OCCUPIED");
};

module.exports = { SHOW_SLOT_INDEX, SHOW_SLOT_KEY, canonicalShowDate, canonicalShowTime, mapShowSlotConflict };
