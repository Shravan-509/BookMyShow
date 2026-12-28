export const haveSameSeatLabels = (left = [], right = []) => {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
    return false;
  }

  const normalize = (seats) => seats.map((seat) => String(seat).trim().toUpperCase()).sort();
  const normalizedLeft = normalize(left);
  const normalizedRight = normalize(right);

  return normalizedLeft.every((seat, index) => seat === normalizedRight[index]);
};

export const getSeatLockRemainingMs = (lockExpiresAt, now = Date.now()) => {
  const expiry = new Date(lockExpiresAt).getTime();
  return Number.isFinite(expiry) ? Math.max(0, expiry - now) : 0;
};

export const formatSeatLockRemaining = (remainingMs) => {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
};

export const getAcquireLockMessage = (code) => {
  if (code === "SEAT_ALREADY_BOOKED") {
    return "One or more selected seats have just been booked. Please choose again.";
  }

  if (code === "SEAT_ALREADY_LOCKED" || code === "SEAT_LOCK_CONFLICT") {
    return "One or more selected seats are temporarily unavailable. Please choose different seats.";
  }

  if (code === "SEAT_LOCK_EXPIRED") {
    return "The seat hold could not be completed. Please try again.";
  }

  if (code === "SHOWSEAT_INVENTORY_NOT_READY") {
    return "Seat availability is temporarily unavailable. Please try again shortly.";
  }

  return "We could not hold the selected seats. Please try again.";
};
