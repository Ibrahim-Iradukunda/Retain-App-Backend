import "dotenv/config";
import { connectToDatabase } from "../config/db.js";
import { backfillDefaults } from "../migrations/backfillDefaults.js";

async function main() {
  await connectToDatabase(process.env.MONGODB_URI);
  const result = await backfillDefaults();
  console.info("Backfill complete:", result);
}

main()
  .catch((error) => {
    console.error("Migration failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await (await import("mongoose")).default.disconnect();
  });
