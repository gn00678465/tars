import { MODELS, type WireCatalogEntry, type WireStatus } from "@tars/protocol";
import type { Catalog, ModelEntry } from "../agent/catalog.ts";

/**
 * The read-only price table and the list's counts, from models.json as it is on disk: nothing here
 * refreshes the list, asks a provider or writes. The page's price table is never a second place
 * to change prices; tars models confirm-prices stays the one.
 */

const ORDER = { active: 0, candidate: 1, disabled: 2, retired: 3 } as const;

export const catalogOrder = (catalog: Catalog): ModelEntry[] =>
  catalog.models.toSorted((a, b) => ORDER[a.status] - ORDER[b.status]);

export function catalogTable(catalog: Catalog): {
  catalog: WireCatalogEntry[];
  catalogTotal: number;
  updatedAt?: string;
} {
  const lastSeen = catalog.models.reduce<string | undefined>(
    (max, m) => (max === undefined || m.lastSeen > max ? m.lastSeen : max),
    undefined,
  );
  return {
    catalog: catalogOrder(catalog).slice(0, MODELS).map(entry),
    catalogTotal: catalog.models.length,
    ...(lastSeen === undefined ? {} : { updatedAt: lastSeen.slice(0, 10) }),
  };
}

function entry(m: ModelEntry): WireCatalogEntry {
  const p = m.price;
  const price =
    p === undefined
      ? undefined
      : Object.fromEntries(
          (["input", "output", "cacheRead", "cacheWrite"] as const)
            .filter((k) => p[k] !== undefined)
            .map((k) => [k, p[k] as number]),
        );
  return {
    provider: m.provider,
    id: m.id.slice(0, 128),
    label: m.label.slice(0, 128),
    status: m.status,
    ...(m.contextWindow === undefined ? {} : { window: m.contextWindow }),
    ...(price === undefined ? {} : { price }),
    ...(m.priceSource === undefined ? {} : { priceSource: m.priceSource }),
    ...(m.pricedAt === undefined ? {} : { pricedAt: m.pricedAt.slice(0, 10) }),
  };
}

export const catalogCounts = (catalog: Catalog): Pick<WireStatus, "candidates" | "retired"> => ({
  candidates: catalog.models.filter((m) => m.status === "candidate").length,
  retired: catalog.models.filter((m) => m.status === "retired").length,
});
