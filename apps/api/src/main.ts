/** Local development server: `pnpm build && pnpm start` with DATABASE_URL in `.env`. */
import { createApp } from "./app.js";

const port = Number(process.env.PORT ?? "3001");
const app = await createApp();
await app.listen(port);
console.log(`Greenroom API on http://localhost:${port}`);
