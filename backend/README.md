# Retain Backend

Retain is a personal expense and monthly budget manager. This project contains the Node.js REST API and MongoDB persistence layer used by the Retain frontend.

## Deployed Application

- Frontend: https://retain-app-frontend.vercel.app
- Backend API: https://retain-app-backend.onrender.com
- Health check: https://retain-app-backend.onrender.com/api/health

The backend is deployed separately from the frontend. The frontend calls this API over HTTPS.

## Features

- JWT-based sign-up, sign-in, and authenticated requests; passwords are stored as bcrypt hashes.
- User-scoped expense and budget access.
- Expense creation, listing, update, and deletion, with search, filters, sorting, and pagination.
- Monthly budgets and personal dashboard summaries.
- Authenticated category browsing and admin-only category management.
- Admin-only platform insights, including expense totals, current-month recorded expenses, spending by category, most/least-used categories, and recent users and expenses.
- Category deletion is rejected when expenses still reference the category, avoiding dangling references.
- Request validation, JSON error responses, security headers, CORS allow-listing, and sign-in rate limiting.

## Technology

- Node.js, Express 5, and ES modules
- MongoDB Atlas with Mongoose
- JSON Web Tokens, bcryptjs, and Zod
- Helmet and CORS

## Local Setup

Requirements: Node.js 20 or newer and access to a MongoDB database.

From this directory, install dependencies and create a local environment file:

```powershell
npm install
Copy-Item .env.example .env
```

Set the values in `.env`:

| Variable         | Purpose                                                                   |
| ---------------- | ------------------------------------------------------------------------- |
| `PORT`           | Local API port; defaults to `4000`.                                       |
| `MONGODB_URI`    | MongoDB connection string for the Retain database.                        |
| `JWT_SECRET`     | Random signing secret of at least 32 characters.                          |
| `CORS_ORIGIN`    | Comma-separated, exact frontend origins; do not include trailing slashes. `http://localhost:5173` is always allowed unless `NODE_ENV=production`. |
| `TRUST_PROXY`    | Optional. Number of proxy hops in front of the API (or an Express `trust proxy` value), so rate limits see each visitor's real IP. |
| `ADMIN_EMAIL`    | Optional email used by the admin bootstrap script.                        |
| `ADMIN_PASSWORD` | Optional bootstrap password; must be at least 14 characters.              |

Use a least-privilege MongoDB user with read/write access to the application database. URL-encode special characters in the connection-string password. Keep `.env` private and never commit or share its secrets.

Start the development server:

```powershell
npm run dev
```

The API listens on `http://localhost:4000` by default. Confirm startup at `http://localhost:4000/api/health`.

Run the backend checks with:

```powershell
npm test
```

## Admin Account Setup

Set `MONGODB_URI`, `ADMIN_EMAIL`, and `ADMIN_PASSWORD` in the local environment, then run:

```powershell
npm run seed:admin
```

The script creates the admin account if it does not exist. If the email already exists, it promotes that account, approves it, and resets its password. Confirm the database URI before running this command, especially if it points to production. Do not put admin credentials in frontend code.

## API

Protected endpoints require:

```http
Authorization: Bearer <JWT>
```

A user object is `{ "id", "name", "email", "role": "user|admin", "trackingMode": "budget|free", "approvalStatus": "pending|approved" }`.

- Sign-in returns `{ "token": "...", "user": { ... } }`. A user still waiting for approval gets `403` with `{ "message": "...", "code": "PENDING_APPROVAL" }`.
- Sign-up returns `201` with `{ "user": { ..., "approvalStatus": "pending" }, "pendingApproval": true, "message": "..." }` and **no token**: an administrator must approve the account first. Accounts that existed before approval was added stay approved.

### Tracking modes

Each user can track spending in one of two modes. They keep separate expenses: an expense recorded in one mode never appears in the other.

- `budget` (default): set a monthly budget, then record expenses against it.
- `free`: record expenses with no budget; every expense adds to the month's `totalBudgetUsed`.

Any request that leaves out `trackingMode` behaves as `budget`, exactly as before. An unknown value returns `400`. Expenses saved before modes existed are `budget` expenses; `npm run migrate` (also run automatically on start) writes that value into them.

| Method   | Endpoint                            | Access    | Purpose                                                            |
| -------- | ----------------------------------- | --------- | ------------------------------------------------------------------ |
| `GET`    | `/api/health`                       | Public    | Service health check.                                              |
| `POST`   | `/api/auth/signup`                  | Public    | Create a user account.                                             |
| `POST`   | `/api/auth/signin`                  | Public    | Sign in and receive a JWT.                                         |
| `GET`    | `/api/auth/me`                      | Signed in | Return the current user.                                           |
| `PATCH`  | `/api/users/me/tracking-mode`       | Signed in | Set the user's tracking mode: `{ "trackingMode": "budget|free" }`. |
| `POST`   | `/api/auth/forgot-password`         | Public    | Ask an administrator for a password reset. Always answers the same. |
| `POST`   | `/api/auth/reset-password`          | Public    | Set a new password with a one-time code from an administrator.     |
| `GET`    | `/api/events`                       | Signed in | Live updates (Server-Sent Events); see below.                      |
| `GET`    | `/api/categories`                   | Signed in | List categories.                                                   |
| `POST`   | `/api/categories`                   | Admin     | Create a category.                                                 |
| `PATCH`  | `/api/categories/:id`               | Admin     | Update a category.                                                 |
| `DELETE` | `/api/categories/:id`               | Admin     | Delete an unused category; returns `409` if expenses reference it. |
| `GET`    | `/api/expenses`                     | Signed in | List the current user's expenses.                                  |
| `POST`   | `/api/expenses`                     | Signed in | Create an expense for the current user.                            |
| `PATCH`  | `/api/expenses/:id`                 | Signed in | Update the current user's expense.                                 |
| `DELETE` | `/api/expenses/:id`                 | Signed in | Delete the current user's expense.                                 |
| `GET`    | `/api/budgets?year=2026`            | Signed in | List the current user's budgets for a year.                        |
| `PUT`    | `/api/budgets`                      | Signed in | Create or update a monthly budget.                                 |
| `GET`    | `/api/dashboard?year=2026&month=10` | Signed in | Return personal monthly spending and budget summaries.             |
| `GET`    | `/api/admin/insights`               | Admin     | Return platform-wide metrics and recent activity.                  |
| `GET`    | `/api/admin/users`                  | Admin     | List all users: `page`, `limit` (max 100), `search`, `status=pending|approved`. |
| `GET`    | `/api/admin/password-resets`        | Admin     | List reset requests, newest first; optional `status=pending|resolved|dismissed`. |
| `DELETE` | `/api/admin/password-resets/:id`    | Admin     | Dismiss a pending reset request (`204`).                           |
| `POST`   | `/api/admin/users/:id/password-reset` | Admin   | Issue a one-time reset code: `{ "code", "expiresAt" }`.            |
| `PATCH`  | `/api/admin/users/:id/approve`      | Admin     | Approve a pending account so the user can sign in.                 |
| `DELETE` | `/api/admin/users/:id`              | Admin     | Delete a user with all their expenses and budgets.                 |

### Expense Listing

`GET /api/expenses` supports these query parameters:

- `page` and `limit` for pagination (`limit` is capped at 100).
- `search` for a case-insensitive title search.
- `category`, `paymentMethod`, `from`, and `to` for filtering.
- `minAmount` and `maxAmount` for amount filtering.
- `sortBy=date|amount` and `order=asc|desc` for sorting.
- `trackingMode=budget|free` (default `budget`) to choose which mode's expenses to list.

`POST /api/expenses` accepts an optional `trackingMode` (default `budget`). `PATCH /api/expenses/:id` ignores `trackingMode`: an expense keeps the mode it was created in.

### Dashboard

`GET /api/dashboard?year=&month=&trackingMode=` returns `year`, `month`, `trackingMode`, `totalSpent`, `expenseCount`, `highestExpense`, `budget`, `remaining`, `budgetStatus`, `byCategory` and `recentExpenses`, counting only expenses in the chosen mode. In `free` mode, `budget` and `remaining` are `0`, `budgetStatus` is `"not-set"`, a saved budget is never used, and `totalBudgetUsed` (equal to `totalSpent`) is added.

The response includes `expenses` and pagination metadata (`page`, `limit`, `total`, and `pages`). Both returned expenses and the count are scoped to the authenticated user.

### Admin Insights Response

`GET /api/admin/insights` requires a valid JWT for a user with the `admin` role. It returns:

- `registeredUsers`, `expenseCount`, and `totalSpending` for the whole platform.
- `currentMonthExpenseCount`, based on expense `createdAt` timestamps in the current UTC month.
- `categoryStats` for all categories, including unused categories, with `{ category, color, total, count }` fields.
- `topCategories` and `bottomCategories`, ranked by expense count and limited to five each.
- `recentUsers` (each with `approvalStatus`) and `recentExpenses`.
- `expenseCountByMode` and `totalSpendingByMode`, e.g. `{ "budget": 10, "free": 4 }`. The overall totals include both modes.
- `pendingUserCount` and `pendingUsers` (oldest first, up to 100) for accounts awaiting approval.

`DELETE /api/admin/users/:id` returns `{ "deleted": { "user", "expenses", "budgets" } }`. It returns `409` for your own account or another administrator, and `404` for an unknown user.

### Password reset (run by an administrator)

1. On the sign-in page the user sends `POST /api/auth/forgot-password` with `{ "email", "message"? }` (message up to 300 characters). The answer is always `200 { "message": "If an account exists, an administrator will contact you." }`, so it never reveals which emails are registered. A repeated request refreshes the pending one. Limited to 5 an hour per email and 20 an hour per IP.
2. The administrator sees it in `GET /api/admin/password-resets?status=pending` (`{ requests: [{ _id, email, message, status, createdAt, user: { _id, name, email } | null }] }`), checks who is asking, and either dismisses it or calls `POST /api/admin/users/:id/password-reset`.
3. That returns `{ "code": "K7MPQ2XA", "expiresAt": "<ISO date>" }`. The code is 8 characters from A–Z and 2–9 without look-alikes (no I, O, 0, 1) and is valid for 24 hours. This is the only time it is shown: the server stores only an HMAC of it. A new code cancels the previous one, and the user's pending requests become `resolved`.
4. The user sends `POST /api/auth/reset-password` with `{ "email", "code", "password" }` (same password rules as sign-up). Case, spaces and dashes in the code are ignored. Any problem with the email or code gives `400 { "message": "That reset code is invalid or has expired.", "code": "INVALID_RESET_CODE" }`. Failed attempts are limited to 5 per 15 minutes per email and IP, and 5 wrong guesses destroy the code.
5. On success the password changes, the code is deleted, and every existing session is signed out (`tokenVersion` in the JWT is checked on each request).

Rate-limited requests get `429 { "message", "code": "RATE_LIMITED" }`.

### Live updates

`GET /api/events` is a Server-Sent Events stream for the signed-in user (send the JWT in the `Authorization` header, e.g. with `fetch`). After each successful write it sends `data: {"topic": "expenses" | "budgets" | "categories" | "users" | "password-resets"}` (only the topic, never the data), and a `: ping` comment every 25 seconds to keep the connection open. Users hear about their own data, administrators about everything, and category changes go to everyone. A user's streams are closed when their password is reset or the account is deleted. The frontend refreshes the matching screens when an event arrives, and falls back to polling if the stream is unavailable. The open connections are kept in the server's memory, which works for a single instance; with more than one instance, put the connection map behind Redis pub/sub.

Common errors use JSON responses: `400` for invalid input, `401` for missing/invalid authentication, `403` for insufficient role, `404` for missing resources, and `409` for conflicts such as deleting a category in use.

## Deployment

The backend is deployed on Render. Configure the service with:

- Build command: `npm install`
- Start command: `npm start`
- `MONGODB_URI`: production MongoDB connection string.
- `JWT_SECRET`: a private random value of at least 32 characters.
- `CORS_ORIGIN`: `https://retain-app-frontend.vercel.app` (add other exact trusted origins as comma-separated values when needed).

Render provides `PORT`; the server uses it automatically. After changing environment variables or backend code, redeploy the Render service. Never expose `MONGODB_URI` or `JWT_SECRET` to the frontend.
