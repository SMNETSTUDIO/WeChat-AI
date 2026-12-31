import { openDatabase } from "./client.js";
import { seedPersonas } from "./seed.js";

const url = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
const db = openDatabase(url);
try {
  await db.ping();
  await seedPersonas(db);
  console.log("Seeded personas into Redis");
} finally {
  await db.close();
}
