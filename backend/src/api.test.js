import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.JWT_SECRET ??= "test-secret-that-is-at-least-32-characters-long";

const { default: app } = await import("./app.js");
const { connectToDatabase } = await import("./config/db.js");
const { backfillDefaults } = await import("./migrations/backfillDefaults.js");
const { default: User } = await import("./models/User.js");
const { default: Expense } = await import("./models/Expense.js");
const { default: Budget } = await import("./models/Budget.js");
const { default: Category } = await import("./models/Category.js");

let mongo;
let server;
let baseUrl;
let category;

async function request(method, path, { token, body } = {}) {
  const response = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}

let userCounter = 0;
// Creates an approved account directly, then signs in through the API to get a real token.
async function signedInUser({ role = "user" } = {}) {
  userCounter += 1;
  const email = `person${userCounter}@example.com`;
  const password = "correct-horse-battery";
  await User.create({ name: `Person ${userCounter}`, email, role, passwordHash: await bcrypt.hash(password, 4), approvalStatus: "approved" });
  const { status, body } = await request("POST", "/auth/signin", { body: { email, password } });
  assert.equal(status, 200);
  return { token: body.token, user: body.user };
}

function expenseBody(overrides = {}) {
  return {
    title: "Lunch",
    amount: 1000,
    category: category._id.toString(),
    date: "2026-10-08T12:00:00.000Z",
    paymentMethod: "cash",
    ...overrides
  };
}

before(async () => {
  mongo = await MongoMemoryServer.create();
  await connectToDatabase(mongo.getUri());
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await Promise.all([User.deleteMany({}), Expense.deleteMany({}), Budget.deleteMany({}), Category.deleteMany({})]);
  category = await Category.create({ name: "Food", slug: "food", color: "#e69f6a" });
});

describe("user tracking preference", () => {
  test("sign-in returns trackingMode, defaulting to budget", async () => {
    const { user } = await signedInUser();
    assert.equal(user.trackingMode, "budget");
  });

  test("PATCH /users/me/tracking-mode updates and returns the user", async () => {
    const { token } = await signedInUser();
    const updated = await request("PATCH", "/users/me/tracking-mode", { token, body: { trackingMode: "free" } });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.user.trackingMode, "free");
    const me = await request("GET", "/auth/me", { token });
    assert.equal(me.body.user.trackingMode, "free");
  });

  test("PATCH /users/me/tracking-mode rejects other values and anonymous requests", async () => {
    const { token } = await signedInUser();
    for (const trackingMode of ["monthly", "", null, 1]) {
      const response = await request("PATCH", "/users/me/tracking-mode", { token, body: { trackingMode } });
      assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(trackingMode)}`);
    }
    assert.equal((await request("PATCH", "/users/me/tracking-mode", { token, body: {} })).status, 400);
    assert.equal((await request("PATCH", "/users/me/tracking-mode", { body: { trackingMode: "free" } })).status, 401);
  });
});

describe("expenses by tracking mode", () => {
  test("POST defaults to budget, accepts free, and rejects invalid modes", async () => {
    const { token } = await signedInUser();
    const plain = await request("POST", "/expenses", { token, body: expenseBody() });
    assert.equal(plain.status, 201);
    assert.equal(plain.body.expense.trackingMode, "budget");

    const free = await request("POST", "/expenses", { token, body: expenseBody({ trackingMode: "free" }) });
    assert.equal(free.status, 201);
    assert.equal(free.body.expense.trackingMode, "free");

    const invalid = await request("POST", "/expenses", { token, body: expenseBody({ trackingMode: "other" }) });
    assert.equal(invalid.status, 400);
  });

  test("GET returns only the requested mode, defaulting to budget, with filters and pagination intact", async () => {
    const { token } = await signedInUser();
    await request("POST", "/expenses", { token, body: expenseBody({ title: "Budget lunch", amount: 100 }) });
    await request("POST", "/expenses", { token, body: expenseBody({ title: "Budget taxi", amount: 300 }) });
    await request("POST", "/expenses", { token, body: expenseBody({ title: "Free lunch", amount: 200, trackingMode: "free" }) });

    const byDefault = await request("GET", "/expenses", { token });
    assert.deepEqual(byDefault.body.expenses.map(({ title }) => title).sort(), ["Budget lunch", "Budget taxi"]);
    assert.equal(byDefault.body.pagination.total, 2);

    const free = await request("GET", "/expenses?trackingMode=free", { token });
    assert.deepEqual(free.body.expenses.map(({ title }) => title), ["Free lunch"]);
    assert.equal(free.body.pagination.total, 1);

    const searched = await request("GET", "/expenses?trackingMode=budget&search=lunch", { token });
    assert.deepEqual(searched.body.expenses.map(({ title }) => title), ["Budget lunch"]);

    const sorted = await request("GET", "/expenses?sortBy=amount&order=asc&limit=1&page=2", { token });
    assert.deepEqual(sorted.body.expenses.map(({ title }) => title), ["Budget taxi"]);
    assert.deepEqual(sorted.body.pagination, { page: 2, limit: 1, total: 2, pages: 2 });

    assert.equal((await request("GET", "/expenses?trackingMode=nope", { token })).status, 400);
  });

  test("expenses saved before tracking modes existed are budget expenses, and the backfill sets the field", async () => {
    const { token, user } = await signedInUser();
    await Expense.collection.insertOne({
      user: new mongoose.Types.ObjectId(user.id),
      title: "Old expense",
      amount: 500,
      category: category._id,
      date: new Date("2026-10-05T12:00:00Z"),
      paymentMethod: "card",
      notes: ""
    });

    assert.deepEqual((await request("GET", "/expenses", { token })).body.expenses.map(({ title }) => title), ["Old expense"]);
    assert.equal((await request("GET", "/expenses?trackingMode=free", { token })).body.expenses.length, 0);

    const result = await backfillDefaults();
    assert.equal(result.expensesBackfilled, 1);
    const stored = await Expense.collection.findOne({ title: "Old expense" });
    assert.equal(stored.trackingMode, "budget");
    assert.equal((await backfillDefaults()).expensesBackfilled, 0);
  });

  test("PATCH keeps working but cannot change trackingMode; DELETE still works", async () => {
    const { token } = await signedInUser();
    const created = await request("POST", "/expenses", { token, body: expenseBody({ trackingMode: "free" }) });
    const id = created.body.expense._id;

    const patched = await request("PATCH", `/expenses/${id}`, { token, body: { title: "Dinner", trackingMode: "budget" } });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.expense.title, "Dinner");
    assert.equal(patched.body.expense.trackingMode, "free");

    assert.equal((await request("PATCH", `/expenses/${id}`, { token, body: { trackingMode: "budget" } })).status, 400);
    assert.equal((await Expense.findById(id)).trackingMode, "free");

    assert.equal((await request("DELETE", `/expenses/${id}`, { token })).status, 204);
    assert.equal(await Expense.countDocuments(), 0);
  });
});

describe("dashboard by tracking mode", () => {
  test("budget mode (and no mode) keeps the existing budget flow and ignores free expenses", async () => {
    const { token } = await signedInUser();
    const budget = await request("PUT", "/budgets", { token, body: { year: 2026, month: 10, amount: 1000 } });
    assert.equal(budget.status, 200);
    await request("POST", "/expenses", { token, body: expenseBody({ amount: 850 }) });
    await request("POST", "/expenses", { token, body: expenseBody({ amount: 5000, trackingMode: "free" }) });

    const implicit = await request("GET", "/dashboard?year=2026&month=10", { token });
    const explicit = await request("GET", "/dashboard?year=2026&month=10&trackingMode=budget", { token });
    assert.deepEqual(implicit.body, explicit.body);
    const { recentExpenses, byCategory, ...summary } = implicit.body;
    assert.deepEqual(summary, {
      year: 2026,
      month: 10,
      trackingMode: "budget",
      totalSpent: 850,
      expenseCount: 1,
      highestExpense: 850,
      budget: 1000,
      remaining: 150,
      budgetStatus: "approaching"
    });
    assert.equal("totalBudgetUsed" in implicit.body, false);
    assert.deepEqual(byCategory, [{ category: "Food", color: "#e69f6a", total: 850, count: 1 }]);
    assert.equal(recentExpenses.length, 1);
  });

  test("free mode totals only free expenses and is never affected by a budget", async () => {
    const { token } = await signedInUser();
    await request("PUT", "/budgets", { token, body: { year: 2026, month: 10, amount: 1000 } });
    await request("POST", "/expenses", { token, body: expenseBody({ amount: 850 }) });
    await request("POST", "/expenses", { token, body: expenseBody({ amount: 300, trackingMode: "free" }) });
    await request("POST", "/expenses", { token, body: expenseBody({ amount: 700, trackingMode: "free" }) });
    // A different month must not count.
    await request("POST", "/expenses", { token, body: expenseBody({ amount: 9999, trackingMode: "free", date: "2026-11-02T12:00:00.000Z" }) });

    const free = await request("GET", "/dashboard?year=2026&month=10&trackingMode=free", { token });
    assert.equal(free.status, 200);
    const { recentExpenses, byCategory, ...summary } = free.body;
    assert.deepEqual(summary, {
      year: 2026,
      month: 10,
      trackingMode: "free",
      totalSpent: 1000,
      expenseCount: 2,
      highestExpense: 700,
      budget: 0,
      remaining: 0,
      budgetStatus: "not-set",
      totalBudgetUsed: 1000
    });
    assert.deepEqual(byCategory, [{ category: "Food", color: "#e69f6a", total: 1000, count: 2 }]);
    assert.ok(recentExpenses.every((expense) => expense.trackingMode === "free"));

    assert.equal((await request("GET", "/dashboard?trackingMode=everything", { token })).status, 400);
  });
});

describe("account approval", () => {
  test("new sign-ups wait for approval and get no token until an admin approves them", async () => {
    const credentials = { name: "New Person", email: "new@example.com", password: "a-long-password" };
    const signup = await request("POST", "/auth/signup", { body: credentials });
    assert.equal(signup.status, 201);
    assert.equal(signup.body.token, undefined);
    assert.equal(signup.body.pendingApproval, true);
    assert.equal(signup.body.user.approvalStatus, "pending");
    assert.equal(signup.body.user.trackingMode, "budget");

    const blocked = await request("POST", "/auth/signin", { body: credentials });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.code, "PENDING_APPROVAL");

    const wrongPassword = await request("POST", "/auth/signin", { body: { ...credentials, password: "not-the-password" } });
    assert.equal(wrongPassword.status, 401);

    const admin = await signedInUser({ role: "admin" });
    const insights = await request("GET", "/admin/insights", { token: admin.token });
    assert.equal(insights.body.pendingUserCount, 1);
    assert.equal(insights.body.pendingUsers[0].email, "new@example.com");

    const approved = await request("PATCH", `/admin/users/${signup.body.user.id}/approve`, { token: admin.token });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.user.approvalStatus, "approved");

    const signin = await request("POST", "/auth/signin", { body: credentials });
    assert.equal(signin.status, 200);
    assert.ok(signin.body.token);
    assert.equal(signin.body.user.approvalStatus, "approved");
  });

  test("users who existed before approval was added keep access", async () => {
    await User.collection.insertOne({
      name: "Old Person", email: "old@example.com", role: "user", passwordHash: await bcrypt.hash("old-password", 4)
    });
    const signin = await request("POST", "/auth/signin", { body: { email: "old@example.com", password: "old-password" } });
    assert.equal(signin.status, 200);
    assert.equal(signin.body.user.approvalStatus, "approved");
    assert.equal(signin.body.user.trackingMode, "budget");
  });
});

describe("admin insights and user management", () => {
  test("insights count both modes and break them down per mode", async () => {
    const admin = await signedInUser({ role: "admin" });
    const { token } = await signedInUser();
    await request("POST", "/expenses", { token, body: expenseBody({ amount: 100 }) });
    await request("POST", "/expenses", { token, body: expenseBody({ amount: 250, trackingMode: "free" }) });
    await request("POST", "/expenses", { token, body: expenseBody({ amount: 50, trackingMode: "free" }) });

    const { status, body } = await request("GET", "/admin/insights", { token: admin.token });
    assert.equal(status, 200);
    assert.equal(body.expenseCount, 3);
    assert.equal(body.totalSpending, 400);
    assert.deepEqual(body.expenseCountByMode, { budget: 1, free: 2 });
    assert.deepEqual(body.totalSpendingByMode, { budget: 100, free: 300 });
    assert.ok(body.recentUsers.every((person) => person.approvalStatus === "approved"));

    assert.equal((await request("GET", "/admin/insights", { token })).status, 403);
  });

  test("deleting a user removes their account, expenses and budgets", async () => {
    const admin = await signedInUser({ role: "admin" });
    const target = await signedInUser();
    const other = await signedInUser();
    await request("POST", "/expenses", { token: target.token, body: expenseBody() });
    await request("POST", "/expenses", { token: target.token, body: expenseBody({ trackingMode: "free" }) });
    await request("PUT", "/budgets", { token: target.token, body: { year: 2026, month: 10, amount: 1000 } });
    await request("POST", "/expenses", { token: other.token, body: expenseBody() });

    assert.equal((await request("DELETE", `/admin/users/${target.user.id}`, { token: other.token })).status, 403);

    const deleted = await request("DELETE", `/admin/users/${target.user.id}`, { token: admin.token });
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body.deleted, { user: target.user.id, expenses: 2, budgets: 1 });
    assert.equal(await User.exists({ _id: target.user.id }), null);
    assert.equal(await Expense.countDocuments(), 1);
    assert.equal(await Budget.countDocuments(), 0);
    assert.equal((await request("GET", "/expenses", { token: target.token })).status, 401);

    assert.equal((await request("DELETE", `/admin/users/${target.user.id}`, { token: admin.token })).status, 404);
    assert.equal((await request("DELETE", `/admin/users/${admin.user.id}`, { token: admin.token })).status, 409);
    const otherAdmin = await signedInUser({ role: "admin" });
    assert.equal((await request("DELETE", `/admin/users/${otherAdmin.user.id}`, { token: admin.token })).status, 409);
  });
});

describe("tracking modes never affect each other", () => {
  const summaryOf = ({ recentExpenses, ...summary }) => ({ ...summary, recentExpenseIds: recentExpenses.map(({ _id }) => _id) });

  async function setUp() {
    const { token } = await signedInUser();
    await request("PUT", "/budgets", { token, body: { year: 2026, month: 10, amount: 5000 } });
    await request("POST", "/expenses", { token, body: expenseBody({ amount: 1200, trackingMode: "budget" }) });
    await request("POST", "/expenses", { token, body: expenseBody({ amount: 400, trackingMode: "free" }) });
    return token;
  }

  test("adding 1000 as free leaves the budget dashboard unchanged", async () => {
    const token = await setUp();
    const before = await request("GET", "/dashboard?year=2026&month=10&trackingMode=budget", { token });
    assert.deepEqual(
      { totalSpent: before.body.totalSpent, remaining: before.body.remaining, budgetStatus: before.body.budgetStatus },
      { totalSpent: 1200, remaining: 3800, budgetStatus: "within" }
    );

    const added = await request("POST", "/expenses", { token, body: expenseBody({ amount: 1000, trackingMode: "free" }) });
    assert.equal(added.status, 201);

    const after = await request("GET", "/dashboard?year=2026&month=10&trackingMode=budget", { token });
    assert.deepEqual(summaryOf(after.body), summaryOf(before.body));
    const free = await request("GET", "/dashboard?year=2026&month=10&trackingMode=free", { token });
    assert.equal(free.body.totalSpent, 1400);
    assert.equal(free.body.totalBudgetUsed, 1400);
  });

  test("adding 1000 as budget leaves the free dashboard unchanged", async () => {
    const token = await setUp();
    const before = await request("GET", "/dashboard?year=2026&month=10&trackingMode=free", { token });
    assert.deepEqual(
      { totalSpent: before.body.totalSpent, totalBudgetUsed: before.body.totalBudgetUsed, budget: before.body.budget, remaining: before.body.remaining, budgetStatus: before.body.budgetStatus },
      { totalSpent: 400, totalBudgetUsed: 400, budget: 0, remaining: 0, budgetStatus: "not-set" }
    );

    const added = await request("POST", "/expenses", { token, body: expenseBody({ amount: 1000, trackingMode: "budget" }) });
    assert.equal(added.status, 201);

    const after = await request("GET", "/dashboard?year=2026&month=10&trackingMode=free", { token });
    assert.deepEqual(summaryOf(after.body), summaryOf(before.body));
    const budget = await request("GET", "/dashboard?year=2026&month=10&trackingMode=budget", { token });
    assert.equal(budget.body.totalSpent, 2200);
    assert.equal(budget.body.remaining, 2800);
  });

  test("requests without trackingMode behave as budget", async () => {
    const token = await setUp();
    const created = await request("POST", "/expenses", { token, body: expenseBody({ amount: 1000 }) });
    assert.equal(created.body.expense.trackingMode, "budget");

    const implicitDashboard = await request("GET", "/dashboard?year=2026&month=10", { token });
    const budgetDashboard = await request("GET", "/dashboard?year=2026&month=10&trackingMode=budget", { token });
    assert.deepEqual(implicitDashboard.body, budgetDashboard.body);
    assert.equal(implicitDashboard.body.trackingMode, "budget");
    assert.equal(implicitDashboard.body.totalSpent, 2200);

    const implicitList = await request("GET", "/expenses", { token });
    const budgetList = await request("GET", "/expenses?trackingMode=budget", { token });
    assert.deepEqual(implicitList.body, budgetList.body);
    assert.equal(implicitList.body.pagination.total, 2);
  });
});

describe("admin user list", () => {
  test("requires an admin: no token gets 401, a non-admin gets 403", async () => {
    const { token } = await signedInUser();
    assert.equal((await request("GET", "/admin/users")).status, 401);
    assert.equal((await request("GET", "/admin/users", { token })).status, 403);
  });

  test("paginates newest first, 20 per page by default", async () => {
    const admin = await signedInUser({ role: "admin" });
    const start = Date.UTC(2026, 0, 1);
    // 24 users plus the admin = 25, each created a minute apart so the order is known.
    await User.insertMany(Array.from({ length: 24 }, (_, index) => ({
      name: `Member ${String(index + 1).padStart(2, "0")}`,
      email: `member${index + 1}@example.com`,
      passwordHash: "hash",
      approvalStatus: "approved",
      createdAt: new Date(start + index * 60_000)
    })));

    const first = await request("GET", "/admin/users", { token: admin.token });
    assert.equal(first.status, 200);
    assert.equal(first.body.users.length, 20);
    assert.deepEqual(first.body.pagination, { page: 1, limit: 20, total: 25, pages: 2 });
    // The admin was created now, so it is newest; then members from newest to oldest.
    assert.equal(first.body.users[0].email, admin.user.email);
    assert.equal(first.body.users[1].name, "Member 24");
    assert.deepEqual(Object.keys(first.body.users[1]).sort(), ["_id", "approvalStatus", "createdAt", "email", "name", "role"]);

    const second = await request("GET", "/admin/users?page=2", { token: admin.token });
    assert.equal(second.body.users.length, 5);
    assert.deepEqual(second.body.pagination, { page: 2, limit: 20, total: 25, pages: 2 });
    assert.deepEqual(second.body.users.map(({ name }) => name), ["Member 05", "Member 04", "Member 03", "Member 02", "Member 01"]);

    const ids = new Set([...first.body.users, ...second.body.users].map(({ _id }) => _id));
    assert.equal(ids.size, 25);
  });

  test("search matches part of a name or email, ignoring case", async () => {
    const admin = await signedInUser({ role: "admin" });
    await User.insertMany([
      { name: "Alice Mukamana", email: "alice@example.com", passwordHash: "hash" },
      { name: "Bob Habimana", email: "bob@retain.rw", passwordHash: "hash" },
      { name: "Carol (test)", email: "carol@example.com", passwordHash: "hash" }
    ]);

    const byName = await request("GET", "/admin/users?search=MUKA", { token: admin.token });
    assert.deepEqual(byName.body.users.map(({ name }) => name), ["Alice Mukamana"]);
    assert.equal(byName.body.pagination.total, 1);

    const byEmail = await request("GET", "/admin/users?search=Retain.RW", { token: admin.token });
    assert.deepEqual(byEmail.body.users.map(({ name }) => name), ["Bob Habimana"]);

    const special = await request("GET", "/admin/users?search=(test)", { token: admin.token });
    assert.deepEqual(special.body.users.map(({ name }) => name), ["Carol (test)"]);

    const none = await request("GET", "/admin/users?search=nobody", { token: admin.token });
    assert.deepEqual(none.body, { users: [], pagination: { page: 1, limit: 20, total: 0, pages: 0 } });
  });

  test("status filters pending, and approved includes users with no stored status", async () => {
    const admin = await signedInUser({ role: "admin" });
    await User.create({ name: "Waiting", email: "waiting@example.com", passwordHash: "hash", approvalStatus: "pending" });
    await User.collection.insertOne({ name: "Legacy", email: "legacy@example.com", role: "user", passwordHash: "hash", createdAt: new Date() });

    const pending = await request("GET", "/admin/users?status=pending", { token: admin.token });
    assert.deepEqual(pending.body.users.map(({ name }) => name), ["Waiting"]);
    assert.equal(pending.body.pagination.total, 1);

    const approved = await request("GET", "/admin/users?status=approved", { token: admin.token });
    const names = approved.body.users.map(({ name }) => name);
    assert.ok(names.includes("Legacy"));
    assert.ok(!names.includes("Waiting"));
    assert.equal(approved.body.pagination.total, 2);
    assert.ok(approved.body.users.every(({ approvalStatus }) => approvalStatus === "approved"));

    const combined = await request("GET", "/admin/users?status=pending&search=legacy", { token: admin.token });
    assert.equal(combined.body.pagination.total, 0);
  });

  test("invalid query values return 400", async () => {
    const admin = await signedInUser({ role: "admin" });
    for (const query of ["limit=101", "limit=0", "page=0", "status=other", `search=${"x".repeat(101)}`]) {
      const response = await request("GET", `/admin/users?${query}`, { token: admin.token });
      assert.equal(response.status, 400, `expected 400 for ${query}`);
    }
  });
});
