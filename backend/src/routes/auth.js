import { Router } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { z } from "zod";
import User from "../models/User.js";
import PasswordResetCode from "../models/PasswordResetCode.js";
import PasswordResetRequest from "../models/PasswordResetRequest.js";
import { PENDING_APPROVAL_MESSAGE, requireAuth } from "../middleware/auth.js";
import { forgotPasswordByEmail, forgotPasswordByIp, normalizeEmail, resetPasswordFailures } from "../middleware/rateLimits.js";
import { disconnectUser, publish } from "../realtime/hub.js";
import { RESET_CODE_MAX_FAILED_ATTEMPTS, resetCodeMatches } from "../utils/resetCode.js";

const router = Router();
// Shared by sign-up and password reset, so both enforce the same password rules.
const passwordSchema = z.string().min(10).max(128);
const signUpSchema = z.object({
  name: z.string().trim().min(2).max(80),
  email: z.string().trim().email().max(254),
  password: passwordSchema
});
const forgotPasswordSchema = z.object({
  email: z.string().trim().email().max(254),
  message: z.string().trim().max(300).optional().default("")
});
const resetPasswordSchema = z.object({
  email: z.string().max(254),
  code: z.string().max(64),
  password: passwordSchema
});

export const FORGOT_PASSWORD_MESSAGE = "If an account exists, an administrator will contact you.";
const INVALID_RESET_CODE = { message: "That reset code is invalid or has expired.", code: "INVALID_RESET_CODE" };
const signInSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128)
});

function createToken(user) {
  return jwt.sign({ sub: user.id, ver: user.tokenVersion ?? 0 }, process.env.JWT_SECRET, { expiresIn: "7d" });
}

export function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    trackingMode: user.trackingMode ?? "budget",
    approvalStatus: user.approvalStatus ?? "approved"
  };
}

router.post("/signup", async (req, res) => {
  const input = signUpSchema.parse(req.body);
  // Persist only the bcrypt hash; plaintext passwords are never stored.
  const user = await User.create({
    name: input.name,
    email: input.email.toLowerCase(),
    passwordHash: await bcrypt.hash(input.password, 12),
    // New accounts cannot use the app until an administrator approves them, so no token is issued yet.
    approvalStatus: "pending"
  });
  publish("users");
  return res.status(201).json({ user: publicUser(user), pendingApproval: true, message: PENDING_APPROVAL_MESSAGE });
});

router.post("/signin", async (req, res) => {
  const input = signInSchema.parse(req.body);
  const user = await User.findOne({ email: input.email.toLowerCase() }).select("+passwordHash");
  if (!user || !(await user.verifyPassword(input.password))) {
    return res.status(401).json({ message: "Email or password is incorrect." });
  }
  // Checked only after the password, so the approval state is never revealed to someone without it.
  if (user.approvalStatus === "pending") {
    return res.status(403).json({ message: PENDING_APPROVAL_MESSAGE, code: "PENDING_APPROVAL" });
  }
  return res.json({ token: createToken(user), user: publicUser(user) });
});

// Public. The answer is the same whether or not the email is registered, so it cannot be used to find accounts.
router.post("/forgot-password", forgotPasswordByIp, forgotPasswordByEmail, async (req, res) => {
  const input = forgotPasswordSchema.parse(req.body);
  const email = normalizeEmail(input.email);
  const user = await User.findOne({ email }).select("_id").lean();
  const update = { $set: { user: user?._id ?? null, message: input.message, createdAt: new Date() } };
  try {
    // A repeated request refreshes the pending one instead of adding a duplicate.
    await PasswordResetRequest.findOneAndUpdate({ email, status: "pending" }, update, { upsert: true, runValidators: true });
  } catch (error) {
    // Two requests at the same moment: the other one created the pending request, so update it.
    if (error.code !== 11000) throw error;
    await PasswordResetRequest.updateOne({ email, status: "pending" }, update);
  }
  publish("password-resets");
  return res.json({ message: FORGOT_PASSWORD_MESSAGE });
});

router.post("/reset-password", resetPasswordFailures, async (req, res) => {
  const input = resetPasswordSchema.parse(req.body);
  const user = await User.findOne({ email: normalizeEmail(input.email) }).select("_id");
  const stored = user && await PasswordResetCode.findOne({ user: user._id });
  // Every failure gives the same answer, so it never shows whether the email, the code or its age was wrong.
  if (!stored || stored.expiresAt <= new Date()) {
    return res.status(400).json(INVALID_RESET_CODE);
  }
  if (!resetCodeMatches(user.id, input.code, stored.codeHash)) {
    // Too many wrong guesses destroy the code, so it cannot be brute-forced across IP addresses.
    const updated = await PasswordResetCode.findOneAndUpdate(
      { _id: stored._id },
      { $inc: { failedAttempts: 1 } },
      { new: true }
    );
    if (updated && updated.failedAttempts >= RESET_CODE_MAX_FAILED_ATTEMPTS) await PasswordResetCode.deleteOne({ _id: stored._id });
    return res.status(400).json(INVALID_RESET_CODE);
  }

  // Deleting first makes the code single-use even if two requests arrive together: only one delete succeeds.
  const claimed = await PasswordResetCode.deleteOne({ _id: stored._id, codeHash: stored.codeHash });
  if (claimed.deletedCount !== 1) {
    return res.status(400).json(INVALID_RESET_CODE);
  }
  await User.updateOne(
    { _id: user._id },
    {
      $set: { passwordHash: await bcrypt.hash(input.password, 12), passwordChangedAt: new Date() },
      // Every JWT issued before now stops working.
      $inc: { tokenVersion: 1 }
    }
  );
  disconnectUser(user.id);
  publish("password-resets");
  return res.json({ message: "Password updated." });
});

router.get("/me", requireAuth, (req, res) => {
  res.json({ user: publicUser(req.user) });
});

export default router;
