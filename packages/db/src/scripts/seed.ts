import { createDatabase } from "../client";
import { loadRootEnv } from "../load-env";
import { seedDatabase } from "../seed/task";

loadRootEnv();

const handle = await createDatabase({ migrate: process.env.RUN_MIGRATIONS !== "false" });
const started = Date.now();

try {
  console.log(`[seed] seeding ${handle.describe()}`);
  const result = await seedDatabase(handle.db, { log: (line) => console.log(line) });
  console.log(
    `[seed] complete: ${result.instruments} instruments, ${result.candles} candles in ${
      Date.now() - started
    }ms`,
  );
} finally {
  await handle.close();
}
