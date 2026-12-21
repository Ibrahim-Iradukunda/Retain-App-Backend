import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import { openStream } from "../realtime/hub.js";

const router = Router();

// The frontend reads this with fetch, so the JWT travels in the Authorization header as usual.
router.get("/", requireAuth, (req, res) => openStream(req, res));

export default router;
