import { rateLimit } from "express-rate-limit";

const HOUR = 60 * 60 * 1000;
const QUARTER_HOUR = 15 * 60 * 1000;

export function normalizeEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function limiter({ windowMs, limit, key, message, skipSuccessfulRequests = false }) {
  return rateLimit({
    windowMs,
    limit,
    keyGenerator: key,
    skipSuccessfulRequests,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    // Same JSON error shape as every other route.
    handler: (req, res) => res.status(429).json({ message, code: "RATE_LIMITED" })
  });
}

const forgotMessage = "Too many password reset requests. Please try again later.";

// Per email: stops one address from being flooded with requests.
export const forgotPasswordByEmail = limiter({
  windowMs: HOUR,
  limit: 5,
  key: (req) => `forgot:email:${normalizeEmail(req.body?.email) || req.ip}`,
  message: forgotMessage
});

// Per IP: a little more room, because many people can share one address (offices, campuses, mobile networks).
export const forgotPasswordByIp = limiter({
  windowMs: HOUR,
  limit: 20,
  key: (req) => `forgot:ip:${req.ip}`,
  message: forgotMessage
});

// Counts only failed attempts (any response of 400 or more), per email and IP together.
export const resetPasswordFailures = limiter({
  windowMs: QUARTER_HOUR,
  limit: 5,
  key: (req) => `reset:${req.ip}:${normalizeEmail(req.body?.email)}`,
  skipSuccessfulRequests: true,
  message: "Too many attempts. Please wait 15 minutes and try again."
});
