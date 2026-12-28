const mongoose = require("mongoose");
const Show = require("../../models/showSchema");

describe("showSchema ticketPricing", () => {
    const buildShow = (overrides = {}) => new Show({
        name: "Evening Show",
        date: "2026-09-03",
        time: "18:00",
        movie: new mongoose.Types.ObjectId(),
        ticketPrice: 200,
        totalSeats: 250,
        theatre: new mongoose.Types.ObjectId(),
        ...overrides,
    });

    test("legacy Show with ticketPrice only remains valid", async () => {
        const show = buildShow();

        await expect(show.validate()).resolves.toBeUndefined();
        expect(show.ticketPrice).toBe(200);
        expect(show.ticketPricing).toEqual({});
    });

    test("physical uniqueness is partial, independent of movie and theatre, and opt-in for deployment", () => {
        expect(Show.schema.options.autoIndex).toBe(false);
        expect(Show.schema.indexes()).toEqual([
            [{ screen: 1, date: 1, time: 1 }, expect.objectContaining({
                name: "uniq_physical_show_slot",
                unique: true,
                partialFilterExpression: { screen: { $type: "objectId" } },
            })],
        ]);
    });

    test.each(["2026-09-03", "2026-09-03T00:00:00Z", "2026-09-03T00:00:00.000Z"])(
        "normalizes %s to the same UTC-midnight key", async (date) => {
            const show = buildShow({ date, time: "00:05" });
            await show.validate();
            expect(show.date.toISOString()).toBe("2026-09-03T00:00:00.000Z");
            expect(show.time).toBe("00:05");
        }
    );

    test.each([
        { date: "2026-02-30" }, { date: "2026-09-03T00:00:00+05:30" },
        { date: "2026-09-02T18:30:00.000Z" }, { time: "9:05" },
        { time: "24:00" }, { time: "09:05:00" },
    ])("rejects ambiguous or invalid slots %j", async (fields) => {
        await expect(buildShow(fields).validate()).rejects.toThrow();
    });

    test("Show with complete ticketPricing is valid", async () => {
        const show = buildShow({
            ticketPricing: {
                STANDARD: 150,
                PREMIUM: 220,
                RECLINER: 320,
            },
        });

        await expect(show.validate()).resolves.toBeUndefined();
        expect(show.ticketPricing.STANDARD).toBe(150);
        expect(show.ticketPricing.PREMIUM).toBe(220);
        expect(show.ticketPricing.RECLINER).toBe(320);
    });

    test("partial ticketPricing is valid", async () => {
        const show = buildShow({
            ticketPricing: {
                STANDARD: 150,
                PREMIUM: 220,
            },
        });

        await expect(show.validate()).resolves.toBeUndefined();
        expect(show.ticketPricing.STANDARD).toBe(150);
        expect(show.ticketPricing.PREMIUM).toBe(220);
        expect(show.ticketPricing.RECLINER).toBeUndefined();
    });

    test("zero pricing is rejected", async () => {
        const show = buildShow({
            ticketPricing: {
                STANDARD: 0,
            },
        });

        await expect(show.validate()).rejects.toThrow(/positive number/);
    });

    test("negative pricing is rejected", async () => {
        const show = buildShow({
            ticketPricing: {
                PREMIUM: -1,
            },
        });

        await expect(show.validate()).rejects.toThrow(/positive number/);
    });

    test("invalid numeric pricing is rejected", async () => {
        const show = buildShow({
            ticketPricing: {
                RECLINER: Number.NaN,
            },
        });

        await expect(show.validate()).rejects.toThrow();
    });
});
