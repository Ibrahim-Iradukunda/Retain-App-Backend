import mongoose from "mongoose";

// A "forgot password" request from the sign-in page. An administrator reviews it and issues a reset code.
const passwordResetRequestSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, lowercase: true, trim: true, maxlength: 254 },
    // The matching account at the time of the request, or null when no account uses this email.
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    message: { type: String, trim: true, maxlength: 300, default: "" },
    status: { type: String, enum: ["pending", "resolved", "dismissed"], default: "pending" },
    // Managed by hand (not by `timestamps`) so a repeated request can move to the top of the list.
    createdAt: { type: Date, default: Date.now }
  },
  { timestamps: { createdAt: false, updatedAt: true } }
);

passwordResetRequestSchema.index({ status: 1, createdAt: -1 });
// At most one pending request per email.
passwordResetRequestSchema.index({ email: 1 }, { unique: true, partialFilterExpression: { status: "pending" } });

export default mongoose.model("PasswordResetRequest", passwordResetRequestSchema);
