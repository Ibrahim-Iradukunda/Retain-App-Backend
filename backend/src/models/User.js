import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { DEFAULT_TRACKING_MODE, TRACKING_MODES } from "../utils/trackingMode.js";

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      maxlength: 254
    },
    passwordHash: { type: String, required: true, select: false },
    role: { type: String, enum: ["user", "admin"], default: "user" },
    trackingMode: { type: String, enum: TRACKING_MODES, default: DEFAULT_TRACKING_MODE },
    // Accounts created before approval existed have no stored value and are treated as approved.
    // Sign-up sets "pending" explicitly, so only new self-registered users wait for an administrator.
    approvalStatus: { type: String, enum: ["pending", "approved"], default: "approved" },
    approvedAt: { type: Date },
    // Part of every JWT. Raising it (after a password reset) signs the user out everywhere.
    tokenVersion: { type: Number, default: 0 },
    passwordChangedAt: { type: Date }
  },
  { timestamps: true }
);

userSchema.methods.verifyPassword = function verifyPassword(password) {
  return bcrypt.compare(password, this.passwordHash);
};

export default mongoose.model("User", userSchema);
