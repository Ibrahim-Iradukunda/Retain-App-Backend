import express from "express";
import cors from "cors";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import authRoutes from "./routes/auth.js";
import categoryRoutes from "./routes/categories.js";
import expenseRoutes from "./routes/expenses.js";
import budgetRoutes from "./routes/budgets.js";
import dashboardRoutes from "./routes/dashboard.js";
import adminRoutes from "./routes/admin.js";
import userRoutes from "./routes/users.js";
import eventRoutes from "./routes/events.js";
import { errorHandler, notFound } from "./middleware/errors.js";

const app = express();
const DEV_ORIGIN = "http://localhost:5173";
const allowedOrigins = (process.env.CORS_ORIGIN ?? DEV_ORIGIN)
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
// The Vite dev server is always allowed outside production, whatever CORS_ORIGIN says.
if (process.env.NODE_ENV !== "production" && !allowedOrigins.includes(DEV_ORIGIN)) allowedOrigins.push(DEV_ORIGIN);

// Behind proxies (Vercel's /_backend rewrite, then Render), set TRUST_PROXY to the number of proxy hops so that
// rate limits see each visitor's own IP address instead of the proxy's.
if (process.env.TRUST_PROXY) {
  const hops = Number(process.env.TRUST_PROXY);
  app.set("trust proxy", Number.isInteger(hops) ? hops : process.env.TRUST_PROXY);
}

app.disable("x-powered-by");
app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error("Origin is not allowed by CORS."));
  }
}));
app.use(express.json({ limit: "32kb" }));
app.use("/api/auth", rateLimit({ windowMs: 15 * 60 * 1000, limit: 100 }), authRoutes);
app.get("/api/health", (req, res) => res.json({ status: "ok" }));
app.use("/api/categories", categoryRoutes);
app.use("/api/expenses", expenseRoutes);
app.use("/api/budgets", budgetRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/users", userRoutes);
app.use("/api/events", eventRoutes);
app.use(notFound);
app.use(errorHandler);

export default app;
