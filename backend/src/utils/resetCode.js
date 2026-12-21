import crypto from "node:crypto";

// A-Z and 2-9 without look-alikes (I, O, 0, 1 are left out): 32 characters, so 8 characters give 40 random bits.
export const RESET_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const RESET_CODE_LENGTH = 8;
export const RESET_CODE_TTL_MS = 24 * 60 * 60 * 1000;
// After this many wrong guesses the code is destroyed and the administrator must issue a new one.
export const RESET_CODE_MAX_FAILED_ATTEMPTS = 5;

export function generateResetCode() {
  let code = "";
  for (let index = 0; index < RESET_CODE_LENGTH; index += 1) {
    code += RESET_CODE_ALPHABET[crypto.randomInt(RESET_CODE_ALPHABET.length)];
  }
  return code;
}

// People type codes in lowercase, with spaces or dashes; all of those mean the same code.
export function normalizeResetCode(code) {
  return String(code ?? "").replace(/[\s-]/g, "").toUpperCase();
}

// Keyed with the server secret and tied to the user, so a leaked database alone cannot be used to guess codes.
export function hashResetCode(userId, code) {
  return crypto
    .createHmac("sha256", process.env.JWT_SECRET)
    .update(`${userId}:${normalizeResetCode(code)}`)
    .digest("hex");
}

export function resetCodeMatches(userId, code, storedHash) {
  const actual = Buffer.from(hashResetCode(userId, code), "hex");
  const expected = Buffer.from(String(storedHash ?? ""), "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
