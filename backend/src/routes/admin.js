import { Router } from "express";
import { z } from "zod";
import Budget from "../models/Budget.js";
import Category from "../models/Category.js";
import Expense from "../models/Expense.js";
import User from "../models/User.js";
import { requireAdmin, requireAuth } from "../middleware/auth.js";
import { escapeRegex, objectIdSchema } from "../utils/validation.js";
import { TRACKING_MODES } from "../utils/trackingMode.js";

const router = Router();
// Every admin endpoint in this router requires both a valid JWT and the admin role.
router.use(requireAuth, requireAdmin);

export function getUtcMonthRange(date = new Date()) {
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
  const end = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
  return { start, end };
}

export function getCurrentMonthExpenseFilter(date = new Date()) {
  const { start, end } = getUtcMonthRange(date);
  // Count when an expense was recorded, rather than the transaction date it describes.
  return { createdAt: { $gte: start, $lt: end } };
}

export function getCategoryRankings(categoryStats) {
  const byMostUsed = (left, right) => right.count - left.count || left.category.localeCompare(right.category);
  const byLeastUsed = (left, right) => left.count - right.count || left.category.localeCompare(right.category);

  return {
    topCategories: [...categoryStats].sort(byMostUsed).slice(0, 5),
    bottomCategories: [...categoryStats].sort(byLeastUsed).slice(0, 5)
  };
}

export function getModeBreakdown(modeStats) {
  const expenseCountByMode = Object.fromEntries(TRACKING_MODES.map((mode) => [mode, 0]));
  const totalSpendingByMode = Object.fromEntries(TRACKING_MODES.map((mode) => [mode, 0]));
  for (const { _id: mode, count, total } of modeStats) {
    expenseCountByMode[mode] = (expenseCountByMode[mode] ?? 0) + count;
    totalSpendingByMode[mode] = (totalSpendingByMode[mode] ?? 0) + total;
  }
  return { expenseCountByMode, totalSpendingByMode };
}

const adminUserFields = "name email role approvalStatus createdAt";

router.get("/insights", async (req, res) => {
  const [
    registeredUsers, expenseStats, categoryStats, currentMonthExpenseCount, recentUsers, recentExpenses, modeStats, pendingUsers
  ] = await Promise.all([
    User.countDocuments(),
    // Platform totals deliberately include both tracking modes.
    Expense.aggregate([{ $group: { _id: null, count: { $sum: 1 }, total: { $sum: "$amount" } } }]),
    // Start with categories so unused ones remain available for the least-used ranking.
    Category.aggregate([
      {
        $lookup: {
          from: Expense.collection.name,
          let: { categoryId: "$_id" },
          pipeline: [
            { $match: { $expr: { $eq: ["$category", "$$categoryId"] } } },
            { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } }
          ],
          as: "expenseStats"
        }
      },
      {
        $project: {
          _id: 0,
          category: "$name",
          color: "$color",
          total: { $ifNull: [{ $arrayElemAt: ["$expenseStats.total", 0] }, 0] },
          count: { $ifNull: [{ $arrayElemAt: ["$expenseStats.count", 0] }, 0] }
        }
      }
    ]),
    Expense.countDocuments(getCurrentMonthExpenseFilter()),
    User.find().select(adminUserFields).sort({ createdAt: -1 }).limit(5).lean(),
    Expense.find().populate("user", "name email").populate("category", "name").sort({ createdAt: -1 }).limit(5).lean(),
    // Expenses saved before tracking modes existed count as "budget".
    Expense.aggregate([
      { $group: { _id: { $ifNull: ["$trackingMode", "budget"] }, count: { $sum: 1 }, total: { $sum: "$amount" } } }
    ]),
    User.find({ approvalStatus: "pending" }).select(adminUserFields).sort({ createdAt: 1 }).limit(100).lean()
  ]);
  categoryStats.sort((left, right) => right.total - left.total || left.category.localeCompare(right.category));
  const { topCategories, bottomCategories } = getCategoryRankings(categoryStats);

  res.json({
    registeredUsers,
    expenseCount: expenseStats[0]?.count ?? 0,
    totalSpending: expenseStats[0]?.total ?? 0,
    currentMonthExpenseCount,
    categoryStats,
    topCategories,
    bottomCategories,
    recentUsers: recentUsers.map(withApprovalStatus),
    recentExpenses,
    ...getModeBreakdown(modeStats),
    pendingUserCount: pendingUsers.length,
    pendingUsers: pendingUsers.map(withApprovalStatus)
  });
});

function withApprovalStatus(user) {
  return { ...user, approvalStatus: user.approvalStatus ?? "approved" };
}

const userListSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(100).optional(),
  status: z.enum(["pending", "approved"]).optional()
});

router.get("/users", async (req, res) => {
  const query = userListSchema.parse(req.query);
  const filter = {};
  if (query.search) {
    const pattern = { $regex: escapeRegex(query.search), $options: "i" };
    filter.$or = [{ name: pattern }, { email: pattern }];
  }
  // Users with no stored approvalStatus predate approval and count as approved.
  if (query.status) filter.approvalStatus = query.status === "pending" ? "pending" : { $ne: "pending" };

  const [users, total] = await Promise.all([
    User.find(filter)
      .select(adminUserFields)
      .sort({ createdAt: -1, _id: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .lean(),
    User.countDocuments(filter)
  ]);
  res.json({
    users: users.map(withApprovalStatus),
    pagination: { page: query.page, limit: query.limit, total, pages: Math.ceil(total / query.limit) }
  });
});

router.patch("/users/:id/approve", async (req, res) => {
  const id = objectIdSchema.parse(req.params.id);
  const user = await User.findByIdAndUpdate(
    id,
    { $set: { approvalStatus: "approved", approvedAt: new Date() } },
    { new: true, runValidators: true }
  ).select(adminUserFields).lean();
  if (!user) {
    return res.status(404).json({ message: "User not found." });
  }
  return res.json({ user });
});

// Removes the account and everything it owns, so no orphaned expenses or budgets remain.
router.delete("/users/:id", async (req, res) => {
  const id = objectIdSchema.parse(req.params.id);
  if (id === req.user.id) {
    return res.status(409).json({ message: "You cannot delete your own account." });
  }
  const user = await User.findById(id).select("role").lean();
  if (!user) {
    return res.status(404).json({ message: "User not found." });
  }
  if (user.role === "admin") {
    return res.status(409).json({ message: "Administrator accounts cannot be deleted here." });
  }
  const [expenses, budgets] = await Promise.all([Expense.deleteMany({ user: id }), Budget.deleteMany({ user: id })]);
  await User.deleteOne({ _id: id });
  return res.json({ deleted: { user: id, expenses: expenses.deletedCount, budgets: budgets.deletedCount } });
});

export default router;
