import mongoose from "mongoose";
import { DEFAULT_TRACKING_MODE, TRACKING_MODES } from "../utils/trackingMode.js";

const expenseSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    title: { type: String, required: true, trim: true, maxlength: 120 },
    amount: { type: Number, required: true, min: 0.01 },
    category: { type: mongoose.Schema.Types.ObjectId, ref: "Category", required: true },
    date: { type: Date, required: true },
    paymentMethod: {
      type: String,
      required: true,
      enum: ["cash", "card", "bank transfer", "mobile money", "other"]
    },
    notes: { type: String, trim: true, maxlength: 500, default: "" },
    // "budget" expenses count against a monthly budget; "free" expenses are tracked with no budget.
    trackingMode: { type: String, enum: TRACKING_MODES, default: DEFAULT_TRACKING_MODE, required: true }
  },
  { timestamps: true }
);

expenseSchema.index({ user: 1, date: -1 });
expenseSchema.index({ user: 1, trackingMode: 1, date: -1 });

export default mongoose.model("Expense", expenseSchema);
