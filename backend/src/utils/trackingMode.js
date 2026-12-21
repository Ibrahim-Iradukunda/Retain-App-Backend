import { z } from "zod";

export const TRACKING_MODES = ["budget", "free"];
export const DEFAULT_TRACKING_MODE = "budget";

export const trackingModeSchema = z.enum(TRACKING_MODES);
// Used for optional request fields: a missing value means "budget", anything other than a known mode is a 400.
export const optionalTrackingModeSchema = trackingModeSchema.default(DEFAULT_TRACKING_MODE);

// Expenses saved before trackingMode existed have no stored value and belong to "budget" mode,
// so match them too, even if the backfill has not run yet.
export function trackingModeFilter(mode) {
  return mode === "free" ? "free" : { $ne: "free" };
}
