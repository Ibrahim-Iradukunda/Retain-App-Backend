import Expense from "../models/Expense.js";
import User from "../models/User.js";

// Idempotent: only documents that are missing a field are touched, so it is safe to run on every start.
export async function backfillDefaults() {
  const [expenses, userModes, userApprovals] = await Promise.all([
    Expense.updateMany({ trackingMode: { $exists: false } }, { $set: { trackingMode: "budget" } }),
    User.updateMany({ trackingMode: { $exists: false } }, { $set: { trackingMode: "budget" } }),
    // Everyone who signed up before approval was introduced keeps access.
    User.updateMany({ approvalStatus: { $exists: false } }, { $set: { approvalStatus: "approved" } })
  ]);
  return {
    expensesBackfilled: expenses.modifiedCount,
    usersTrackingModeBackfilled: userModes.modifiedCount,
    usersApprovalBackfilled: userApprovals.modifiedCount
  };
}
