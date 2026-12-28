const mongoose = require("mongoose");
const AppError = require("../../utils/AppError");
const { createMockResponse } = require("../helpers/mockExpress");

const THEATRE_ID = new mongoose.Types.ObjectId().toString();
const SCREEN_ID = new mongoose.Types.ObjectId().toString();
const MOVIE_ID = new mongoose.Types.ObjectId().toString();
const PARTNER_ID = new mongoose.Types.ObjectId().toString();

const showPayload = {
  name: "Evening Show",
  date: "2026-09-03",
  time: "18:00",
  movie: MOVIE_ID,
  ticketPrice: 200,
  totalSeats: 650,
  theatre: THEATRE_ID,
};

const selectQuery = (value) => ({
  select: jest.fn().mockResolvedValue(value),
});

const populateQuery = (value) => ({
  populate: jest.fn().mockReturnThis(),
  then: (resolve) => resolve(value),
});

const loadController = ({
  screenError = null,
  auditClassification = "READY",
  initializeResult = null,
  transactionError = null,
  existingShowSeatCount = 0,
} = {}) => {
  jest.resetModules();

  const actualMongoose = jest.requireActual("mongoose");
  const session = {
    withTransaction: jest.fn(async (callback) => {
      if (transactionError) {
        throw transactionError;
      }
      return callback();
    }),
    endSession: jest.fn(),
  };
  const mongooseMock = {
    ...actualMongoose,
    startSession: jest.fn().mockResolvedValue(session),
  };

  function Show(payload) {
    Show.lastPayload = payload;
    Object.assign(this, { _id: "show-1", ...payload });
    this.save = jest.fn().mockResolvedValue(this);
    Show.lastInstance = this;
  }
  Show.findById = jest.fn();
  Show.findByIdAndUpdate = jest.fn();
  Show.findByIdAndDelete = jest.fn();
  Show.find = jest.fn();

  const Theatre = {
    findById: jest.fn(() => selectQuery({ _id: THEATRE_ID, owner: PARTNER_ID })),
  };

  const screenService = {
    ensureActiveScreenForTheatre: jest.fn(() => {
      if (screenError) {
        throw screenError;
      }
      return Promise.resolve({ _id: SCREEN_ID, theatre: THEATRE_ID, capacity: 250, isActive: true });
    }),
  };

  const showSeatService = {
    SHOW_SEAT_AUDIT_CLASSIFICATION: {
      READY: "READY",
      ALREADY_INITIALIZED: "ALREADY_INITIALIZED",
      INCOMPLETE_SCREEN_LAYOUT: "INCOMPLETE_SCREEN_LAYOUT",
      NO_ACTIVE_SEATS: "NO_ACTIVE_SEATS",
      OTHER_ERROR: "OTHER_ERROR",
    },
    auditShowSeatInitialization: jest.fn().mockResolvedValue({
      classification: auditClassification,
      screenCapacity: 250,
      activeSeatCount: 250,
      expectedShowSeatCount: 250,
    }),
    initializeShowSeats: jest.fn().mockResolvedValue(initializeResult || {
      initialized: true,
      insertedCount: 250,
      persistedCount: 250,
    }),
  };

  const showSeatRepository = {
    countByShow: jest.fn().mockResolvedValue(existingShowSeatCount),
    deleteByShow: jest.fn().mockResolvedValue({ deletedCount: existingShowSeatCount }),
  };

  showSeatService.saveShowWithInventory = jest.fn(async (show, session, timing) => {
    const { timeShowStage } = require("../../utils/showCreationTiming");
    const result = await timeShowStage(timing, "layoutPreflight",
      () => showSeatService.auditShowSeatInitialization(show, { session }));
    if (result.classification !== "READY") {
      const code = result.classification === "NO_ACTIVE_SEATS"
        ? "SCREEN_HAS_NO_ACTIVE_SEATS" : "SCREEN_LAYOUT_INCOMPLETE";
      throw new AppError("Screen layout rejected", 409, code);
    }
    await timeShowStage(timing, "showSave", () => show.save({ session }));
    return showSeatService.initializeShowSeats(show, { session }, timing);
  });

  jest.doMock("mongoose", () => mongooseMock);
  jest.doMock("../../models/showSchema", () => Show);
  jest.doMock("../../models/theatreSchema", () => Theatre);
  jest.doMock("../../services/screenService", () => screenService);
  jest.doMock("../../services/showSeatService", () => showSeatService);
  jest.doMock("../../repositories/showSeatRepository", () => showSeatRepository);

  return {
    Show,
    Theatre,
    screenService,
    showSeatService,
    showSeatRepository,
    mongooseMock,
    session,
    controller: require("../../controllers/ShowController"),
  };
};

const request = (body) => ({
  body,
  user: { role: "admin" },
  userId: PARTNER_ID,
});

describe("Show screen association", () => {
  test("legacy Show creation without Screen remains valid", async () => {
    const { controller, Show, screenService, showSeatService, mongooseMock } = loadController();
    const res = createMockResponse();

    await controller.addShow(request(showPayload), res, jest.fn());

    expect(screenService.ensureActiveScreenForTheatre).not.toHaveBeenCalled();
    expect(showSeatService.initializeShowSeats).not.toHaveBeenCalled();
    expect(mongooseMock.startSession).not.toHaveBeenCalled();
    expect(Show.lastPayload).toEqual({ ...showPayload, date: new Date("2026-09-03T00:00:00Z") });
    expect(res.send).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  test("Show creation persists valid ticketPricing without changing legacy payload compatibility", async () => {
    const { controller, Show } = loadController();
    const res = createMockResponse();

    await controller.addShow(request({
      ...showPayload,
      ticketPricing: {
        STANDARD: 150,
        PREMIUM: 220,
        RECLINER: 320,
      },
    }), res, jest.fn());

    expect(Show.lastPayload).toEqual(expect.objectContaining({
      ticketPrice: 200,
      ticketPricing: {
        STANDARD: 150,
        PREMIUM: 220,
        RECLINER: 320,
      },
    }));
    expect(res.send).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  test("invalid ticketPricing rejects Show creation", async () => {
    const { controller, Show } = loadController();
    const res = createMockResponse();
    const next = jest.fn();

    await controller.addShow(request({
      ...showPayload,
      ticketPricing: {
        STANDARD: 0,
      },
    }), res, next);

    expect(Show.lastPayload).toBeUndefined();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({
      statusCode: 400,
      code: "INVALID_TICKET_PRICING",
    }));
  });

  test("Show creation accepts valid Screen and initializes ShowSeat inventory transactionally", async () => {
    const { controller, Show, screenService, showSeatService, mongooseMock, session } = loadController();
    const res = createMockResponse();

    await controller.addShow(request({ ...showPayload, screen: SCREEN_ID, totalSeats: 999 }), res, jest.fn());

    expect(mongooseMock.startSession).toHaveBeenCalledTimes(1);
    expect(session.withTransaction).toHaveBeenCalledTimes(1);
    expect(session.endSession).toHaveBeenCalledTimes(1);
    expect(screenService.ensureActiveScreenForTheatre).toHaveBeenCalledWith(expect.any(Object), {
      screenId: SCREEN_ID,
      theatreId: THEATRE_ID,
    }, { session });
    expect(Show.lastPayload.screen).toBe(SCREEN_ID);
    expect(Show.lastPayload.totalSeats).toBe(250);
    expect(showSeatService.auditShowSeatInitialization).toHaveBeenCalledWith(expect.objectContaining({
      _id: "show-1",
      screen: SCREEN_ID,
      totalSeats: 250,
      bookedSeats: [],
    }), { session });
    expect(showSeatService.initializeShowSeats).toHaveBeenCalledWith(expect.objectContaining({
      _id: "show-1",
      screen: SCREEN_ID,
    }), { session }, undefined);
    expect(res.send).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  test("scheduler-style screen payload without totalSeats derives capacity and initializes inventory", async () => {
    const { controller, Show, showSeatService } = loadController();
    const res = createMockResponse();

    await controller.addShow(
      request({
        name: showPayload.name,
        date: showPayload.date,
        time: showPayload.time,
        movie: showPayload.movie,
        ticketPrice: showPayload.ticketPrice,
        theatre: showPayload.theatre,
        screen: SCREEN_ID,
      }),
      res,
      jest.fn()
    );

    expect(Show.lastPayload.totalSeats).toBe(250);
    expect(showSeatService.initializeShowSeats).toHaveBeenCalled();
  });

  test("a slot duplicate rejects the transaction and maps to an occupied conflict", async () => {
    const duplicate = Object.assign(new Error("index: uniq_physical_show_slot dup key:"), { code: 11000 });
    const { controller, session, showSeatService, Show } = loadController();
    showSeatService.saveShowWithInventory.mockImplementation(async (show) => {
      show.save.mockRejectedValue(duplicate);
      await show.save({ session });
    });
    const res = createMockResponse();
    const next = jest.fn();
    await controller.addShow(request({ ...showPayload, screen: SCREEN_ID }), res, next);
    await expect(session.withTransaction.mock.results[0].value).rejects.toBe(duplicate);
    expect(Show.lastInstance.save).toHaveBeenCalled();
    expect(showSeatService.initializeShowSeats).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: "SHOW_SLOT_OCCUPIED" }));
    expect(res.send).not.toHaveBeenCalled();
  });

  test.each(["uniq_physical_show_slot", "_id_"])("edit maps only the slot index conflict (%s)", async (index) => {
    const duplicate = Object.assign(new Error(`index: ${index} dup key:`), { code: 11000 });
    const { controller, Show } = loadController();
    Show.findById.mockReturnValue(selectQuery({ theatre: THEATRE_ID, screen: SCREEN_ID }));
    Show.findByIdAndUpdate.mockReturnValue({ populate: jest.fn().mockRejectedValue(duplicate) });
    const next = jest.fn();
    await controller.updateShow(
      { ...request({ date: "2026-09-03T00:00:00Z", time: "09:05" }), params: { id: "show-1" } },
      createMockResponse(), next
    );
    expect(Show.findByIdAndUpdate.mock.calls[0][1]).toMatchObject({
      date: new Date("2026-09-03T00:00:00Z"), time: "09:05",
    });
    expect(next).toHaveBeenCalledWith(index === "_id_" ? duplicate
      : expect.objectContaining({ statusCode: 409, code: "SHOW_SLOT_OCCUPIED" }));
  });

  test("a repeated transaction callback constructs and audits a fresh Show", async () => {
    const { controller, session, showSeatService } = loadController();
    session.withTransaction.mockImplementation(async (callback) => {
      await callback();
      await callback();
    });

    await controller.addShow(request({ ...showPayload, screen: SCREEN_ID }), createMockResponse(), jest.fn());

    expect(showSeatService.auditShowSeatInitialization).toHaveBeenCalledTimes(2);
    const [[first, firstOptions], [second, secondOptions]] = showSeatService.auditShowSeatInitialization.mock.calls;
    expect(first).not.toBe(second);
    expect(firstOptions.session).toBe(session);
    expect(secondOptions.session).toBe(session);
  });

  test("invalid or cross-Theatre Screen rejects Show creation", async () => {
    const screenError = new AppError("Screen must belong to the selected theatre", 400, "SCREEN_THEATRE_MISMATCH");
    const { controller, Show } = loadController({ screenError });
    const res = createMockResponse();
    const next = jest.fn();

    await controller.addShow(request({ ...showPayload, screen: SCREEN_ID }), res, next);

    expect(Show.lastPayload).toBeUndefined();
    expect(next).toHaveBeenCalledWith(screenError);
  });

  test("zero active Seats reject screen-aware Show creation before save", async () => {
    const { controller, Show } = loadController({ auditClassification: "NO_ACTIVE_SEATS" });
    const res = createMockResponse();
    const next = jest.fn();

    await controller.addShow(request({ ...showPayload, screen: SCREEN_ID }), res, next);

    expect(Show.lastPayload).toEqual(expect.objectContaining({ screen: SCREEN_ID }));
    expect(Show.lastInstance.save).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({
      statusCode: 409,
      code: "SCREEN_HAS_NO_ACTIVE_SEATS",
    }));
  });

  test("incomplete Screen layout rejects screen-aware Show creation before save", async () => {
    const { controller, showSeatService } = loadController({ auditClassification: "INCOMPLETE_SCREEN_LAYOUT" });
    const res = createMockResponse();
    const next = jest.fn();

    await controller.addShow(request({ ...showPayload, screen: SCREEN_ID }), res, next);

    expect(showSeatService.initializeShowSeats).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({
      statusCode: 409,
      code: "SCREEN_LAYOUT_INCOMPLETE",
    }));
  });

  test("ShowSeat initialization failure aborts the create transaction", async () => {
    const { controller, showSeatService, session } = loadController({
      initializeResult: {
        initialized: false,
        persistedCount: 0,
        classification: "OTHER_ERROR",
      },
    });
    const res = createMockResponse();
    const next = jest.fn();

    await controller.addShow(request({ ...showPayload, screen: SCREEN_ID }), res, next);

    expect(showSeatService.initializeShowSeats).toHaveBeenCalled();
    expect(session.endSession).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({
      statusCode: 500,
      code: "SHOWSEAT_INITIALIZATION_FAILED",
    }));
  });

  test("a final inventory count mismatch rejects the transaction callback", async () => {
    const { controller, session } = loadController({
      initializeResult: { initialized: false, persistedCount: 249 },
    });
    const res = createMockResponse();
    const next = jest.fn();
    await controller.addShow(request({ ...showPayload, screen: SCREEN_ID }), res, next);
    await expect(session.withTransaction.mock.results[0].value).rejects.toMatchObject({
      code: "SHOWSEAT_INITIALIZATION_FAILED",
    });
    expect(res.send).not.toHaveBeenCalled();
  });

  test.each([true, false])("enabled creation timing preserves the outcome (initialized=%s)", async (initialized) => {
    const env = jest.replaceProperty(process, "env", { ...process.env, SHOW_CREATION_TIMING: "true" });
    const log = jest.spyOn(console, "info").mockImplementation(() => {});
    try {
      const { controller, session } = loadController({
        initializeResult: { initialized, persistedCount: initialized ? 250 : 0 },
      });
      const res = createMockResponse();
      const next = jest.fn();
      await controller.addShow({ ...request({ ...showPayload, screen: SCREEN_ID }), id: "req-1" }, res, next);
      expect(session.withTransaction).toHaveBeenCalledTimes(1);
      expect(session.endSession).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledTimes(1);
      expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
        event: "show_creation_timing",
        requestId: "req-1",
        transactionCallbackAttempts: 1,
        stagesMs: {
          withTransaction: expect.any(Number),
          transactionCallbacks: expect.any(Number),
          showSave: expect.any(Number),
        },
      });
      if (initialized) {
        expect(res.send).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
        expect(next).not.toHaveBeenCalled();
      } else {
        expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: "SHOWSEAT_INITIALIZATION_FAILED" }));
      }
    } finally {
      log.mockRestore();
      env.restore();
    }
  });

  test("transaction support failure returns a clear operational error", async () => {
    const { controller } = loadController({
      transactionError: new Error("Transaction numbers are only allowed on a replica set member or mongos"),
    });
    const res = createMockResponse();
    const next = jest.fn();

    await controller.addShow(request({ ...showPayload, screen: SCREEN_ID }), res, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({
      statusCode: 500,
      code: "SHOW_TRANSACTION_REQUIRED",
    }));
  });

  test("Show update validates supplied Screen", async () => {
    const { controller, Show, screenService } = loadController();
    const res = createMockResponse();
    Show.findById.mockReturnValue(selectQuery({ _id: "show-1", theatre: THEATRE_ID }));
    Show.findByIdAndUpdate.mockReturnValue(populateQuery({ _id: "show-1", ...showPayload, screen: SCREEN_ID }));

    await controller.updateShow(
      { ...request({ ...showPayload, screen: SCREEN_ID }), params: { id: "show-1" } },
      res,
      jest.fn()
    );

    expect(screenService.ensureActiveScreenForTheatre).toHaveBeenCalledWith(expect.any(Object), {
      screenId: SCREEN_ID,
      theatreId: THEATRE_ID,
    }, {});
    expect(Show.findByIdAndUpdate).toHaveBeenCalledWith(
      "show-1",
      expect.objectContaining({ screen: SCREEN_ID, totalSeats: 250 }),
      expect.any(Object)
    );
  });

  test("changing Screen on an initialized Show is rejected", async () => {
    const otherScreenId = new mongoose.Types.ObjectId().toString();
    const { controller, Show, showSeatRepository } = loadController({ existingShowSeatCount: 250 });
    const res = createMockResponse();
    const next = jest.fn();
    Show.findById.mockReturnValue(selectQuery({ _id: "show-1", theatre: THEATRE_ID, screen: SCREEN_ID }));

    await controller.updateShow(
      { ...request({ ...showPayload, screen: otherScreenId }), params: { id: "show-1" } },
      res,
      next
    );

    expect(showSeatRepository.countByShow).toHaveBeenCalledWith("show-1");
    expect(Show.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({
      statusCode: 409,
      code: "SHOW_SCREEN_CHANGE_NOT_ALLOWED_AFTER_INVENTORY",
    }));
  });

  test("normal non-screen Show edits continue to work", async () => {
    const { controller, Show, screenService, showSeatRepository } = loadController({ existingShowSeatCount: 250 });
    const res = createMockResponse();
    Show.findById.mockReturnValue(selectQuery({ _id: "show-1", theatre: THEATRE_ID, screen: SCREEN_ID }));
    Show.findByIdAndUpdate.mockReturnValue(populateQuery({ _id: "show-1", ...showPayload, screen: SCREEN_ID }));

    await controller.updateShow(
      { ...request({ ticketPrice: 225 }), params: { id: "show-1" } },
      res,
      jest.fn()
    );

    expect(screenService.ensureActiveScreenForTheatre).not.toHaveBeenCalled();
    expect(showSeatRepository.countByShow).not.toHaveBeenCalled();
    expect(Show.findByIdAndUpdate).toHaveBeenCalledWith(
      "show-1",
      expect.objectContaining({ ticketPrice: 225 }),
      expect.any(Object)
    );
  });

  test("valid ticketPricing update succeeds", async () => {
    const { controller, Show } = loadController();
    const res = createMockResponse();
    Show.findById.mockReturnValue(selectQuery({ _id: "show-1", theatre: THEATRE_ID, screen: SCREEN_ID }));
    Show.findByIdAndUpdate.mockReturnValue(populateQuery({
      _id: "show-1",
      ...showPayload,
      ticketPricing: {
        STANDARD: 175,
        PREMIUM: 250,
      },
      screen: SCREEN_ID,
    }));

    await controller.updateShow(
      {
        ...request({
          ticketPricing: {
            STANDARD: 175,
            PREMIUM: 250,
          },
        }),
        params: { id: "show-1" },
      },
      res,
      jest.fn()
    );

    expect(Show.findByIdAndUpdate).toHaveBeenCalledWith(
      "show-1",
      expect.objectContaining({
        ticketPricing: {
          STANDARD: 175,
          PREMIUM: 250,
        },
      }),
      expect.any(Object)
    );
    expect(res.send).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  test("invalid ticketPricing update is rejected", async () => {
    const { controller, Show } = loadController();
    const res = createMockResponse();
    const next = jest.fn();
    Show.findById.mockReturnValue(selectQuery({ _id: "show-1", theatre: THEATRE_ID, screen: SCREEN_ID }));

    await controller.updateShow(
      {
        ...request({
          ticketPricing: {
            PREMIUM: -10,
          },
        }),
        params: { id: "show-1" },
      },
      res,
      next
    );

    expect(Show.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({
      statusCode: 400,
      code: "INVALID_TICKET_PRICING",
    }));
  });

  test("hard-deleting an initialized Show deletes ShowSeats in the same transaction", async () => {
    const { controller, Show, showSeatRepository, mongooseMock, session } = loadController({ existingShowSeatCount: 250 });
    const res = createMockResponse();
    Show.findById.mockReturnValue(selectQuery({ _id: "show-1", theatre: THEATRE_ID }));
    Show.findByIdAndDelete.mockResolvedValue({ _id: "show-1" });

    await controller.deleteShow(
      { ...request({}), params: { id: "show-1" } },
      res,
      jest.fn()
    );

    expect(mongooseMock.startSession).toHaveBeenCalledTimes(1);
    expect(session.withTransaction).toHaveBeenCalledTimes(1);
    expect(showSeatRepository.deleteByShow).toHaveBeenCalledWith("show-1", { session });
    expect(Show.findByIdAndDelete).toHaveBeenCalledWith("show-1", { session });
    expect(res.send).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  test("legacy Show deletion without inventory keeps existing hard-delete behavior", async () => {
    const { controller, Show, showSeatRepository, mongooseMock } = loadController({ existingShowSeatCount: 0 });
    const res = createMockResponse();
    Show.findById.mockReturnValue(selectQuery({ _id: "show-1", theatre: THEATRE_ID }));
    Show.findByIdAndDelete.mockResolvedValue({ _id: "show-1" });

    await controller.deleteShow(
      { ...request({}), params: { id: "show-1" } },
      res,
      jest.fn()
    );

    expect(showSeatRepository.deleteByShow).not.toHaveBeenCalled();
    expect(mongooseMock.startSession).not.toHaveBeenCalled();
    expect(Show.findByIdAndDelete).toHaveBeenCalledWith("show-1");
  });

  test("legacy Show creation without Screen keeps submitted totalSeats", async () => {
    const { controller, Show } = loadController();
    const res = createMockResponse();

    await controller.addShow(request({ ...showPayload, totalSeats: 300 }), res, jest.fn());

    expect(Show.lastPayload.totalSeats).toBe(300);
    expect(Show.lastPayload.screen).toBeUndefined();
  });

  test("movie showtime lookup populates Theatre city display data", async () => {
    const { controller, Show } = loadController();
    const res = createMockResponse();
    const city = { _id: "city-1", cityName: "Visakhapatnam" };
    const theatre = {
      _id: THEATRE_ID,
      _doc: {
        _id: THEATRE_ID,
        name: "Sangam Theatre",
        address: "Beach Road, Visakhapatnam, 530003",
        city,
      },
    };
    const show = {
      _id: "show-1",
      theatre,
      screen: { _id: SCREEN_ID, name: "Screen 1" },
    };
    const query = populateQuery([show]);
    Show.find.mockReturnValue(query);

    await controller.getTheatresWithShowsByMovie(
      { body: { movie: MOVIE_ID, date: "2026-09-12" } },
      res,
      jest.fn()
    );

    expect(Show.find).toHaveBeenCalledWith({ movie: MOVIE_ID, date: "2026-09-12" });
    expect(query.populate).toHaveBeenNthCalledWith(1, {
      path: "theatre",
      populate: {
        path: "city",
        select: "cityName",
      },
    });
    expect(query.populate).toHaveBeenNthCalledWith(2, "screen", "name screenNumber capacity theatre isActive");
    expect(res.send).toHaveBeenCalledWith({
      success: true,
      message: "All shows have been fetched",
      data: [
        expect.objectContaining({
          _id: THEATRE_ID,
          city,
          shows: [show],
        }),
      ],
    });
  });
});
