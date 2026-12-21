import jwt from "jsonwebtoken";
import User from "../models/User.js";

export const PENDING_APPROVAL_MESSAGE = "Your account is waiting for administrator approval.";

export async function requireAuth(req, res, next) {
  const token = req.get("authorization")?.match(/^Bearer (.+)$/i)?.[1];
  if (!token) {
    return res.status(401).json({ message: "Sign in to continue." });
  }

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const user = await User.findById(payload.sub).select("_id name email role trackingMode approvalStatus tokenVersion");
    // Tokens issued before tokenVersion existed carry no version and match the default of 0.
    if (!user || (payload.ver ?? 0) !== (user.tokenVersion ?? 0)) {
      return res.status(401).json({ message: "Your session is no longer valid." });
    }
    if (user.approvalStatus === "pending") {
      return res.status(403).json({ message: PENDING_APPROVAL_MESSAGE, code: "PENDING_APPROVAL" });
    }
    req.user = user;
    return next();
  } catch (error) {
    if (error.name === "JsonWebTokenError" || error.name === "TokenExpiredError") {
      return res.status(401).json({ message: "Your session is invalid or has expired." });
    }
    return next(error);
  }
}

export function requireAdmin(req, res, next) {
  if (req.user?.role !== "admin") {
    return res.status(403).json({ message: "Administrator access is required." });
  }
  return next();
}
