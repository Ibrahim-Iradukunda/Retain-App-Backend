import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.JWT_SECRET ??= "test-secret-that-is-at-least-32-characters-long";

const { default: app } = await import("./app.js");
const { connectToDatabase } = await import("./config/db.js");
const { default: User } = await import("./models/User.js");
const { default: Category } = await import("./models/Category.js");
const { default: PasswordResetRequest } = await import("./models/PasswordResetRequest.js");
const { default: PasswordResetCode } = await import("./models/PasswordResetCode.js");
const { FORGOT_PASSWORD_MESSAGE } = await import("./routes/auth.js");
const { generateResetCode, RESET_CODE_ALPHABET } = await import("./utils/resetCode.js");

let mongo;
let server;
let baseUrl;
let counter = 0;
const PASSWORD = "original-password-1";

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

// Every test uses fresh emails, so the per-email rate limits never carry over between tests.
async function account({ role = "user" } = {}) {
  counter += 1;
  const email = `reset${counter}@example.com`;
  await User.create({ name: `Reset Person ${counter}`, email, role, passwordHash: await bcrypt.hash(PASSWORD, 4), approvalStatus: "approved" });
  const signin = await request("POST", "/auth/signin", { body: { email, password: PASSWORD } });
  assert.equal(signin.status, 200);
  return { email, token: signin.body.token, user: signin.body.user };
}

async function issueCode(adminToken, userId) {
  const response = await request("POST", `/admin/users/${userId}/password-reset`, { token: adminToken });
  assert.equal(response.status, 200);
  return response.body;
}

before(async () => {
  mongo = await MongoMemoryServer.create();
  await connectToDatabase(mongo.getUri());
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await Promise.all([User.deleteMany({}), PasswordResetRequest.deleteMany({}), PasswordResetCode.deleteMany({}), Category.deleteMany({})]);
});

describe("POST /auth/forgot-password", () => {
  test("gives the same answer whether or not the account exists", async () => {
    const { email, user } = await account();
    const known = await request("POST", "/auth/forgot-password", { body: { email: `  ${email.toUpperCase()} `, message: "Please call me" } });
    const unknown = await request("POST", "/auth/forgot-password", { body: { email: "nobody-here@example.com" } });

    assert.equal(known.status, 200);
    assert.equal(unknown.status, 200);
    assert.deepEqual(known.body, { message: FORGOT_PASSWORD_MESSAGE });
    assert.deepEqual(unknown.body, known.body);

    const stored = await PasswordResetRequest.findOne({ email }).lean();
    assert.equal(stored.user.toString(), user.id);
    assert.equal(stored.message, "Please call me");
    assert.equal(stored.status, "pending");
    assert.equal((await PasswordResetRequest.findOne({ email: "nobody-here@example.com" }).lean()).user, null);
  });

  test("a repeated request updates the pending one instead of adding a duplicate", async () => {
    const { email } = await account();
    await request("POST", "/auth/forgot-password", { body: { email, message: "first" } });
    const first = await PasswordResetRequest.findOne({ email }).lean();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await request("POST", "/auth/forgot-password", { body: { email, message: "second" } });

    const all = await PasswordResetRequest.find({ email }).lean();
    assert.equal(all.length, 1);
    assert.equal(all[0].message, "second");
    assert.ok(all[0].createdAt > first.createdAt);
  });

  test("rejects a message over 300 characters and an invalid email", async () => {
    assert.equal((await request("POST", "/auth/forgot-password", { body: { email: "long@example.com", message: "x".repeat(301) } })).status, 400);
    assert.equal((await request("POST", "/auth/forgot-password", { body: { email: "not-an-email" } })).status, 400);
  });

  test("is rate-limited per email", async () => {
    const email = "flood@example.com";
    for (let index = 0; index < 5; index += 1) {
      assert.equal((await request("POST", "/auth/forgot-password", { body: { email } })).status, 200);
    }
    const blocked = await request("POST", "/auth/forgot-password", { body: { email } });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.code, "RATE_LIMITED");
    assert.equal(typeof blocked.body.message, "string");
  });
});

describe("admin password reset routes", () => {
  test("need an admin: 401 without a token, 403 for a normal user", async () => {
    const { token, user } = await account();
    const id = new mongoose.Types.ObjectId().toString();
    const routes = [["GET", "/admin/password-resets?status=pending"], ["DELETE", `/admin/password-resets/${id}`], ["POST", `/admin/users/${user.id}/password-reset`]];
    for (const [method, path] of routes) {
      assert.equal((await request(method, path)).status, 401, `${method} ${path} without a token`);
      assert.equal((await request(method, path, { token })).status, 403, `${method} ${path} as a user`);
    }
    assert.equal(await PasswordResetCode.countDocuments(), 0);
  });

  test("list newest first with the matching account, and dismiss with 204", async () => {
    const admin = await account({ role: "admin" });
    const { email, user } = await account();
    await request("POST", "/auth/forgot-password", { body: { email: "stranger@example.com" } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await request("POST", "/auth/forgot-password", { body: { email, message: "locked out" } });

    const list = await request("GET", "/admin/password-resets?status=pending", { token: admin.token });
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.requests.map((item) => item.email), [email, "stranger@example.com"]);
    const [newest, oldest] = list.body.requests;
    assert.deepEqual(Object.keys(newest).sort(), ["_id", "createdAt", "email", "message", "status", "user"]);
    assert.deepEqual(newest.user, { _id: user.id, name: user.name, email });
    assert.equal(newest.message, "locked out");
    assert.equal(oldest.user, null);

    const dismissed = await request("DELETE", `/admin/password-resets/${oldest._id}`, { token: admin.token });
    assert.equal(dismissed.status, 204);
    assert.equal((await PasswordResetRequest.findById(oldest._id)).status, "dismissed");
    const after = await request("GET", "/admin/password-resets?status=pending", { token: admin.token });
    assert.deepEqual(after.body.requests.map((item) => item.email), [email]);

    const missing = new mongoose.Types.ObjectId().toString();
    assert.equal((await request("DELETE", `/admin/password-resets/${missing}`, { token: admin.token })).status, 404);
    assert.equal((await request("GET", "/admin/password-resets?status=other", { token: admin.token })).status, 400);
  });

  test("issuing a code returns it once, stores only a hash, and resolves pending requests", async () => {
    const admin = await account({ role: "admin" });
    const { email, user } = await account();
    await request("POST", "/auth/forgot-password", { body: { email } });

    const before = Date.now();
    const { code, expiresAt } = await issueCode(admin.token, user.id);
    assert.match(code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
    const lifetime = new Date(expiresAt).getTime() - before;
    assert.ok(lifetime > 23.9 * 3600_000 && lifetime <= 24 * 3600_000 + 5000, `expires in ${lifetime} ms`);

    const stored = await PasswordResetCode.findOne({ user: user.id }).lean();
    assert.notEqual(stored.codeHash, code);
    assert.ok(!JSON.stringify(stored).includes(code));
    assert.equal((await PasswordResetRequest.findOne({ email })).status, "resolved");

    const missing = new mongoose.Types.ObjectId().toString();
    assert.equal((await request("POST", `/admin/users/${missing}/password-reset`, { token: admin.token })).status, 404);
  });

  test("codes avoid look-alike characters", () => {
    assert.equal(RESET_CODE_ALPHABET.length, 32);
    assert.doesNotMatch(RESET_CODE_ALPHABET, /[IO01]/);
    for (let index = 0; index < 200; index += 1) assert.match(generateResetCode(), /^[A-HJ-NP-Z2-9]{8}$/);
  });
});

describe("POST /auth/reset-password", () => {
  const invalid = { message: "That reset code is invalid or has expired.", code: "INVALID_RESET_CODE" };

  test("a valid code sets the new password, works only once, and signs out old sessions", async () => {
    const admin = await account({ role: "admin" });
    const { email, token: oldToken, user } = await account();
    const { code } = await issueCode(admin.token, user.id);

    // Codes are accepted in lowercase and with a dash, as people often type them.
    const typed = `${code.slice(0, 4)}-${code.slice(4)}`.toLowerCase();
    const reset = await request("POST", "/auth/reset-password", { body: { email: email.toUpperCase(), code: typed, password: "brand-new-password" } });
    assert.equal(reset.status, 200);
    assert.deepEqual(reset.body, { message: "Password updated." });
    assert.equal(await PasswordResetCode.countDocuments({ user: user.id }), 0);

    // The old JWT no longer works.
    const me = await request("GET", "/auth/me", { token: oldToken });
    assert.equal(me.status, 401);

    assert.equal((await request("POST", "/auth/signin", { body: { email, password: PASSWORD } })).status, 401);
    const signin = await request("POST", "/auth/signin", { body: { email, password: "brand-new-password" } });
    assert.equal(signin.status, 200);
    assert.equal((await request("GET", "/auth/me", { token: signin.body.token })).status, 200);

    const again = await request("POST", "/auth/reset-password", { body: { email, code, password: "another-new-password" } });
    assert.equal(again.status, 400);
    assert.deepEqual(again.body, invalid);
  });

  test("a wrong code, an unknown email or no code at all give the same 400", async () => {
    const admin = await account({ role: "admin" });
    const { email, token, user } = await account();
    const { code } = await issueCode(admin.token, user.id);
    const wrong = code[0] === "A" ? `B${code.slice(1)}` : `A${code.slice(1)}`;

    const attempts = [
      { email, code: wrong },
      { email: "unknown@example.com", code },
      { email: "unknown@example.com", code: "" }
    ];
    for (const body of attempts) {
      const response = await request("POST", "/auth/reset-password", { body: { ...body, password: "brand-new-password" } });
      assert.equal(response.status, 400);
      assert.deepEqual(response.body, invalid);
    }
    // A wrong guess changes nothing.
    assert.equal((await request("GET", "/auth/me", { token })).status, 200);
    assert.equal((await request("POST", "/auth/signin", { body: { email, password: PASSWORD } })).status, 200);
  });

  test("an expired code is rejected", async () => {
    const admin = await account({ role: "admin" });
    const { email, user } = await account();
    const { code } = await issueCode(admin.token, user.id);
    await PasswordResetCode.updateOne({ user: user.id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });

    const response = await request("POST", "/auth/reset-password", { body: { email, code, password: "brand-new-password" } });
    assert.equal(response.status, 400);
    assert.deepEqual(response.body, invalid);
    assert.equal((await request("POST", "/auth/signin", { body: { email, password: PASSWORD } })).status, 200);
  });

  test("a new code cancels the earlier one", async () => {
    const admin = await account({ role: "admin" });
    const { email, user } = await account();
    const first = await issueCode(admin.token, user.id);
    const second = await issueCode(admin.token, user.id);
    assert.equal(await PasswordResetCode.countDocuments({ user: user.id }), 1);

    if (first.code !== second.code) {
      assert.equal((await request("POST", "/auth/reset-password", { body: { email, code: first.code, password: "brand-new-password" } })).status, 400);
    }
    assert.equal((await request("POST", "/auth/reset-password", { body: { email, code: second.code, password: "brand-new-password" } })).status, 200);
  });

  test("the new password must follow the sign-up rules", async () => {
    const admin = await account({ role: "admin" });
    const { email, user } = await account();
    const { code } = await issueCode(admin.token, user.id);
    const response = await request("POST", "/auth/reset-password", { body: { email, code, password: "short" } });
    assert.equal(response.status, 400);
    // The code is still usable after a rejected password.
    assert.equal((await request("POST", "/auth/reset-password", { body: { email, code, password: "long-enough-password" } })).status, 200);
  });

  test("failed attempts are rate-limited, and five wrong guesses destroy the code", async () => {
    const admin = await account({ role: "admin" });
    const { email, user } = await account();
    const { code } = await issueCode(admin.token, user.id);
    const wrong = code[0] === "A" ? `B${code.slice(1)}` : `A${code.slice(1)}`;

    for (let index = 0; index < 5; index += 1) {
      assert.equal((await request("POST", "/auth/reset-password", { body: { email, code: wrong, password: "brand-new-password" } })).status, 400);
    }
    assert.equal(await PasswordResetCode.countDocuments({ user: user.id }), 0);
    const blocked = await request("POST", "/auth/reset-password", { body: { email, code, password: "brand-new-password" } });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.code, "RATE_LIMITED");
  });
});

describe("live updates over GET /api/events", () => {
  // Opens a stream and collects every `change` topic it receives.
  async function openStream(token) {
    const controller = new AbortController();
    const response = await fetch(`${baseUrl}/api/events`, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal });
    const topics = [];
    const waiters = [];
    const done = (async () => {
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      try {
        for (;;) {
          const { value, done: finished } = await reader.read();
          if (finished) return;
          buffer += value;
          const blocks = buffer.split("\n\n");
          buffer = blocks.pop();
          for (const block of blocks) {
            const data = block.split("\n").find((line) => line.startsWith("data:"));
            // Comments (": ping", ": connected") have no data line and are skipped.
            if (data) topics.push(JSON.parse(data.slice(5)).topic);
          }
          waiters.forEach((check) => check());
        }
      } catch {
        // Aborted at the end of the test.
      }
    })();
    const waitFor = (topic) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no "${topic}" event; got ${JSON.stringify(topics)}`)), 3000);
      const check = () => { if (topics.includes(topic)) { clearTimeout(timer); resolve(); } };
      waiters.push(check);
      check();
    });
    return { response, topics, waitFor, done, close: async () => { controller.abort(); await done; } };
  }

  test("needs a signed-in user", async () => {
    assert.equal((await request("GET", "/events")).status, 401);
  });

  test("CORS lets the dev frontend send the Authorization header", async () => {
    const response = await fetch(`${baseUrl}/api/events`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:5173",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "authorization"
      }
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), "http://localhost:5173");
    assert.match(response.headers.get("access-control-allow-headers"), /authorization/i);
  });

  test("closes a user's streams when their password is reset", async () => {
    const admin = await account({ role: "admin" });
    const { email, token, user } = await account();
    const stream = await openStream(token);
    const { code } = await issueCode(admin.token, user.id);
    const reset = await request("POST", "/auth/reset-password", { body: { email, code, password: "brand-new-password" } });
    assert.equal(reset.status, 200);
    // The server ends the stream, so reading finishes without the test aborting it.
    await Promise.race([stream.done, new Promise((_, reject) => setTimeout(() => reject(new Error("stream stayed open")), 3000))]);
  });

  test("tells the owner and admins about a change, and nobody else", async () => {
    const admin = await account({ role: "admin" });
    const owner = await account();
    const other = await account();
    const category = await Category.create({ name: "Food", slug: "food" });
    const [adminStream, ownerStream, otherStream] = await Promise.all([admin, owner, other].map(({ token }) => openStream(token)));
    try {
      assert.equal(ownerStream.response.status, 200);
      const headers = ownerStream.response.headers;
      assert.match(headers.get("content-type"), /text\/event-stream/);
      assert.match(headers.get("cache-control"), /no-cache/);
      assert.equal(headers.get("x-accel-buffering"), "no");

      const created = await request("POST", "/expenses", {
        token: owner.token,
        body: { title: "Lunch", amount: 10, category: category._id.toString(), date: "2026-10-08T12:00:00.000Z", paymentMethod: "cash" }
      });
      assert.equal(created.status, 201);
      await Promise.all([ownerStream.waitFor("expenses"), adminStream.waitFor("expenses")]);

      // A category change goes to everyone; once the other user has it, any earlier event would have arrived too.
      await request("POST", "/categories", { token: admin.token, body: { name: "Travel" } });
      await otherStream.waitFor("categories");
      assert.deepEqual(otherStream.topics, ["categories"]);

      await request("POST", "/auth/forgot-password", { body: { email: owner.email } });
      await adminStream.waitFor("password-resets");
      assert.ok(!ownerStream.topics.includes("password-resets"));
    } finally {
      await Promise.all([adminStream, ownerStream, otherStream].map((stream) => stream.close()));
    }
  });
});
