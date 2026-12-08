export {
  candidateContentHash,
  localDate,
  normalizeName,
  normalizeText,
  normalizeTitle,
  startsOnDate,
} from "./normalize.js";

/** Path of the Prisma schema inside this package, for tooling. */
export const PRISMA_SCHEMA_PATH = new URL("../prisma/schema.prisma", import.meta.url);
