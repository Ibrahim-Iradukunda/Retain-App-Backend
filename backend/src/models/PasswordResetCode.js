import mongoose from "mongoose";

// The one live reset code for a user. Only an HMAC of the code is stored, never the code itself.
const passwordResetCodeSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    codeHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    failedAttempts: { type: Number, default: 0 }
  },
  { timestamps: true }
);

// MongoDB removes expired codes in the background; the reset route also checks expiresAt itself.
passwordResetCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model("PasswordResetCode", passwordResetCodeSchema);
