// Types for the shared store-link merger.
import type { CatalogPayload } from "./catalog";

export function normStoreKey(text: unknown): string;
export function mergeSavedStoreLinks(
  catalog: CatalogPayload,
  platformsCfg: unknown,
  ledger: unknown,
  spotifyData: unknown,
): CatalogPayload;
