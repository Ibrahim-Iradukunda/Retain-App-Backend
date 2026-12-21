import { Router } from "express";
import { z } from "zod";
import User from "../models/User.js";
import { requireAuth } from "../middleware/auth.js";
import { trackingModeSchema } from "../utils/trackingMode.js";
import { publicUser } from "./auth.js";
import { publish } from "../realtime/hub.js";

const router = Router();
const trackingModeBodySchema = z.object({ trackingMode: trackingModeSchema });

router.patch("/me/tracking-mode", requireAuth, async (req, res) => {
  const { trackingMode } = trackingModeBodySchema.parse(req.body);
  const user = await User.findByIdAndUpdate(req.user.id, { $set: { trackingMode } }, { new: true, runValidators: true });
  if (!user) {
    return res.status(401).json({ message: "Your session is no longer valid." });
  }
  publish("users", { userId: req.user.id });
  return res.json({ user: publicUser(user) });
});

export default router;
