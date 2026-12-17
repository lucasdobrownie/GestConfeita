export type Dimension = "massa" | "volume" | "contagem";
export const UNITS = {
  g: { dimension: "massa", factorToBase: 1 },
  kg: { dimension: "massa", factorToBase: 1000 },
  ml: { dimension: "volume", factorToBase: 1 },
  l: { dimension: "volume", factorToBase: 1000 },
  un: { dimension: "contagem", factorToBase: 1 },
} as const;
export type UnitCode = keyof typeof UNITS;
export const UNIT_CODES = Object.keys(UNITS) as UnitCode[];
export function isUnitCode(v: unknown): v is UnitCode {
  return typeof v === "string" && v in UNITS;
}
/** Converte quantidade entre unidades. Entre massa e volume exige densidade (g/ml). */
export function convertQty(qty: number, from: UnitCode, to: UnitCode, densityGPerMl?: number | null): number {
  if (!Number.isFinite(qty) || qty < 0) throw new Error("quantidade_invalida");
  const f = UNITS[from], t = UNITS[to];
  if (f.dimension === t.dimension) return (qty * f.factorToBase) / t.factorToBase;
  if ((f.dimension === "massa" && t.dimension === "volume") || (f.dimension === "volume" && t.dimension === "massa")) {
    if (!densityGPerMl || densityGPerMl <= 0) throw new Error("densidade_necessaria");
    const grams = f.dimension === "massa" ? qty * f.factorToBase : qty * f.factorToBase * densityGPerMl;
    const ml = grams / densityGPerMl;
    return t.dimension === "massa" ? grams / t.factorToBase : ml / t.factorToBase;
  }
  throw new Error("conversao_incompativel");
}
/** Custo por unidade base (g/ml/un) a partir do preço de compra. Ex.: saco 5 kg por R$ 25 → R$ 0,005/g. */
export function unitCostBase(purchasePrice: number, purchaseQty: number, purchaseUnit: UnitCode, baseUnit: UnitCode, densityGPerMl?: number | null): number {
  if (purchasePrice < 0 || purchaseQty <= 0) throw new Error("compra_invalida");
  const qtyBase = convertQty(purchaseQty, purchaseUnit, baseUnit, densityGPerMl);
  if (qtyBase <= 0) throw new Error("compra_invalida");
  return purchasePrice / qtyBase;
}
export function slugify(name: string): string {
  const s = name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return s || "item";
}
