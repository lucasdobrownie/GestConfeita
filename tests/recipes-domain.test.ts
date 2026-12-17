import { test } from "node:test";
import assert from "node:assert/strict";
import { Dec } from "../lib/domain/decimal";
import {
  computeRecipeCost,
  expandRecipeLeaves,
  detectCycle,
  convertQtyDec,
  SECTION_TITLES,
  type RecipeCostNode,
} from "../lib/domain/recipe-cost";
import { round2, unitCost, priceFromMarkupPct, marginPctFromMarkupPct } from "../lib/domain/pricing";

const ing = (
  ingredientId: string,
  qty: number | string,
  unit: "g" | "kg" | "ml" | "l" | "un",
  baseUnit: "g" | "kg" | "ml" | "l" | "un",
  unitCostBase: number | string | null,
  extra: Record<string, unknown> = {},
) => ({ type: "ingrediente" as const, ingredientId, qty, unit, baseUnit, unitCostBase, ...extra });

test("decimal exato: 0.1+0.2, half-up e operações", () => {
  assert.equal(Dec.from(0.1).add(0.2).toString(), "0.3");
  assert.equal(Dec.from("2.675").format(2), "2.68");
  assert.equal(Dec.from(2.675).format(2), "2.68"); // float 2.6749999... não vaza
  assert.equal(Dec.from("-2.675").format(2), "-2.68"); // simétrico, longe de zero
  assert.equal(Dec.from("2.5").format(0), "3");
  assert.equal(Dec.from("1,50").add("2.25").toString(), "3.75");
  assert.equal(Dec.from("10").sub("0.1").mul(3).div(2).toString(), "14.85");
  assert.equal(Dec.from(1).div(3).toString(), "0.3333333333");
  assert.equal(Dec.from("0.005").cmp("0.01"), -1);
  assert.ok(Dec.from(0).isZero());
  assert.ok(Dec.from("-0.01").isNegative());
  assert.equal(round2(2.675), 2.68);
  assert.equal(round2(-2.675), -2.68);
  assert.throws(() => Dec.from("abc"), /decimal_invalido/);
  assert.throws(() => Dec.from(1).div(0), /divisao_por_zero/);
});

test("subtotais por seção: massa × recheio × cobertura × calda + diretos", () => {
  const node: RecipeCostNode = {
    recipeId: "bolo",
    name: "Bolo",
    yieldQty: 10,
    yieldUnit: "un",
    packagingCost: "1.50",
    gasCost: "0.50",
    energyCost: "0.25",
    laborMinutes: 30,
    laborRate: 20, // mão de obra = 10.00
    markupPct: 100,
    sections: [
      {
        kind: "massa",
        items: [
          ing("farinha", "0.5", "kg", "g", "0.004"), // 500 g × 0,004 = 2,00
          ing("acucar", 200, "g", "g", "0.005"), // 1,00
        ],
      },
      {
        kind: "recheio",
        items: [
          ing("leite-condensado", 395, "g", "g", "0.02"), // 7,90
          ing("manteiga", 50, "g", "g", "0.04"), // 2,00
        ],
      },
      { kind: "cobertura", items: [ing("chocolate", "0.2", "kg", "g", "0.045")] }, // 200 g = 9,00
      {
        kind: "calda",
        items: [
          ing("leite", 100, "ml", "ml", "0.006"), // 0,60
          ing("acucar", 50, "g", "g", "0.005"), // 0,25
        ],
      },
    ],
  };
  const r = computeRecipeCost(node);
  const sub = Object.fromEntries(r.sectionSubtotals.map((s) => [s.kind, s.subtotal.format(2)]));
  assert.deepEqual(sub, { massa: "3.00", recheio: "9.90", cobertura: "9.00", calda: "0.85" });
  assert.equal(r.sectionSubtotals[0].title, SECTION_TITLES.massa);
  assert.equal(r.sectionSubtotals[1].title, "Ingredientes do recheio");
  assert.equal(r.ingredientsCost.format(2), "22.75");
  assert.equal(r.componentsCost.format(2), "0.00");
  assert.equal(r.laborCost.format(2), "10.00");
  assert.equal(r.directCost.format(2), "12.25");
  assert.equal(r.totalCost.format(2), "35.00");
  assert.equal(r.unitCost.format(2), "3.50");
  assert.equal(r.suggestedTotal.format(2), "70.00");
  assert.equal(r.suggestedUnit.format(2), "7.00");
  assert.equal(r.marginPct.format(2), "50.00");
  assert.equal(r.isComplete, true);
  assert.equal(r.depth, 1);
});

test("conversão kg→g e ml↔g só com densidade", () => {
  assert.equal(convertQtyDec("1.5", "kg", "g").toString(), "1500");
  assert.equal(convertQtyDec(250, "g", "kg").toString(), "0.25");
  assert.equal(convertQtyDec(100, "ml", "g", "1.03").toString(), "103");
  assert.equal(convertQtyDec(103, "g", "ml", "1.03").toString(), "100");
  assert.throws(() => convertQtyDec(100, "ml", "g"), /densidade_necessaria/);
  assert.throws(() => convertQtyDec(1, "un", "g", "1"), /conversao_incompativel/);

  const comDensidade: RecipeCostNode = {
    recipeId: "x",
    yieldQty: 1,
    yieldUnit: "un",
    sections: [
      { kind: "massa", items: [ing("leite", 100, "ml", "g", "0.01", { densityGPerMl: "1.03" })] },
    ],
  };
  const r = computeRecipeCost(comDensidade);
  assert.equal(r.sectionSubtotals[0].items[0].normalizedQty.toString(), "103");
  assert.equal(r.totalCost.format(2), "1.03");

  const semDensidade: RecipeCostNode = {
    ...comDensidade,
    sections: [{ kind: "massa", items: [ing("leite", 100, "ml", "g", "0.01")] }],
  };
  assert.throws(() => computeRecipeCost(semDensidade), /densidade_necessaria/);
});

// Brigadeiro (folha): ingredientes 10,90 + gás 0,10 = 11,00 p/ 400 g
const brigadeiro: RecipeCostNode = {
  recipeId: "brigadeiro",
  versionId: "brigadeiro-v1",
  name: "Brigadeiro",
  yieldQty: 400,
  yieldUnit: "g",
  gasCost: "0.10",
  sections: [
    {
      kind: "recheio",
      items: [
        ing("leite-condensado", 395, "g", "g", "0.02"), // 7,90
        ing("chocolate", 50, "g", "g", "0.04"), // 2,00
        ing("manteiga", 20, "g", "g", "0.05"), // 1,00
      ],
    },
  ],
};
// Recheio montado: brigadeiro inteiro (11,00) + creme 3,00 + mão de obra 1,00 = 15,00 p/ 500 g
const recheioMontado: RecipeCostNode = {
  recipeId: "recheio-montado",
  versionId: "recheio-v1",
  name: "Recheio montado",
  yieldQty: 500,
  yieldUnit: "g",
  laborMinutes: 6,
  laborRate: 10,
  sections: [
    {
      kind: "recheio",
      items: [
        {
          type: "receita",
          componentRecipeId: "brigadeiro",
          componentVersionId: "brigadeiro-v1",
          qty: 400,
          unit: "g",
          component: brigadeiro,
        },
        ing("creme", 100, "g", "g", "0.03"),
      ],
    },
  ],
};

test("receita composta em 3 níveis sem duplicar custo", () => {
  const brownie: RecipeCostNode = {
    recipeId: "brownie",
    name: "Brownie",
    yieldQty: 15,
    yieldUnit: "un",
    packagingCost: 2,
    gasCost: 1,
    energyCost: "0.50",
    laborMinutes: 9,
    laborRate: 10, // diretos da mãe = 5,00
    sections: [
      {
        kind: "massa",
        items: [ing("farinha", 500, "g", "g", "0.004"), ing("acucar", 200, "g", "g", "0.005")], // 3,00
      },
      {
        kind: "recheio",
        items: [
          {
            type: "receita",
            componentRecipeId: "recheio-montado",
            componentVersionId: "recheio-v1",
            qty: 250, // metade do recheio: 15,00 × 250/500 = 7,50 (uma vez só)
            unit: "g",
            component: recheioMontado,
          },
        ],
      },
    ],
  };
  const r = computeRecipeCost(brownie);
  assert.equal(r.depth, 3);
  assert.equal(r.ingredientsCost.format(2), "3.00"); // só nível atual
  assert.equal(r.componentsCost.format(2), "7.50");
  assert.equal(r.directCost.format(2), "5.00");
  assert.equal(r.totalCost.format(2), "15.50");
  assert.equal(r.sectionSubtotals[1].subtotal.format(2), "7.50");
  const line = r.sectionSubtotals[1].items[0];
  assert.equal(line.cost?.format(2), "7.50");
  assert.equal(line.component?.totalCost.format(2), "15.00");
  assert.equal(line.component?.componentsCost.format(2), "11.00");

  // Explosão da mesma ficha: folhas escaladas, sem custo direto virar ingrediente
  const leaves = Object.fromEntries(expandRecipeLeaves(brownie).map((l) => [l.ingredientId, l]));
  assert.equal(leaves["farinha"].qty.toString(), "500");
  assert.equal(leaves["leite-condensado"].qty.toString(), "197.5"); // 395 × 1/2
  assert.equal(leaves["chocolate"].qty.toString(), "25");
  assert.equal(leaves["creme"].qty.toString(), "50");
});

test("ciclo direto e indireto rejeitados com caminho", () => {
  const a: RecipeCostNode = { recipeId: "a", name: "A", yieldQty: 1, yieldUnit: "un", sections: [] };
  a.sections = [
    {
      kind: "massa",
      items: [
        { type: "receita", componentRecipeId: "a", componentVersionId: "a-v1", qty: 1, unit: "un", component: a },
      ],
    },
  ];
  assert.throws(() => computeRecipeCost(a), /receita_ciclo: A -> A/);

  const mk = (id: string): RecipeCostNode => ({
    recipeId: id,
    name: id.toUpperCase(),
    yieldQty: 1,
    yieldUnit: "un",
    sections: [],
  });
  const [nA, nB, nC] = [mk("a"), mk("b"), mk("c")];
  const link = (from: RecipeCostNode, to: RecipeCostNode) =>
    (from.sections = [
      {
        kind: "massa",
        items: [
          {
            type: "receita",
            componentRecipeId: to.recipeId,
            componentVersionId: `${to.recipeId}-v1`,
            qty: 1,
            unit: "un",
            component: to,
          },
        ],
      },
    ]);
  link(nA, nB);
  link(nB, nC);
  link(nC, nA);
  assert.throws(() => computeRecipeCost(nA), /receita_ciclo: A -> B -> C -> A/);
  assert.throws(() => expandRecipeLeaves(nA), /receita_ciclo/);

  const edges = { a: ["b"], b: ["c"], c: ["a"] };
  assert.deepEqual(detectCycle(edges, "b", "a"), ["b", "c", "a"]);
  assert.deepEqual(detectCycle(new Map(Object.entries(edges)), "a", "c"), ["a", "b", "c"]);
  assert.equal(detectCycle(edges, "a", "x"), null);
  assert.deepEqual(detectCycle(edges, "a", "a"), ["a", "a"]);
});

test("profundidade máxima de composição", () => {
  const chain = (levels: number): RecipeCostNode => {
    let node: RecipeCostNode = {
      recipeId: `n${levels}`,
      yieldQty: 1,
      yieldUnit: "un",
      sections: [{ kind: "massa", items: [ing("base", 1, "un", "un", 1)] }],
    };
    for (let i = levels - 1; i >= 1; i--) {
      node = {
        recipeId: `n${i}`,
        yieldQty: 1,
        yieldUnit: "un",
        sections: [
          {
            kind: "massa",
            items: [
              {
                type: "receita",
                componentRecipeId: node.recipeId,
                componentVersionId: `${node.recipeId}-v1`,
                qty: 1,
                unit: "un",
                component: node,
              },
            ],
          },
        ],
      };
    }
    return node;
  };
  assert.equal(computeRecipeCost(chain(10)).depth, 10);
  assert.throws(() => computeRecipeCost(chain(11)), /profundidade_maxima/);
  assert.throws(() => computeRecipeCost(chain(3), { maxDepth: 2 }), /profundidade_maxima/);
});

test("explosão em folhas agrega o mesmo ingrediente e inclui embalagem", () => {
  const comp: RecipeCostNode = {
    recipeId: "comp",
    yieldQty: 400,
    yieldUnit: "g",
    sections: [{ kind: "recheio", items: [ing("acucar", 80, "g", "g", "0.005")] }],
  };
  const node: RecipeCostNode = {
    recipeId: "mae",
    yieldQty: 10,
    yieldUnit: "un",
    sections: [
      { kind: "massa", items: [ing("acucar", 200, "g", "g", "0.005")] },
      {
        kind: "recheio",
        items: [
          ing("acucar", "0.1", "kg", "g", "0.005"), // 100 g
          {
            type: "receita",
            componentRecipeId: "comp",
            componentVersionId: "comp-v1",
            qty: 200, // metade do componente: 40 g de açúcar
            unit: "g",
            component: comp,
          },
        ],
      },
      {
        kind: "embalagem",
        items: [ing("caixa", 10, "un", "un", "0.80", { kind: "embalagem", name: "Caixa" })],
      },
    ],
  };
  const leaves = expandRecipeLeaves(node, 2); // escala da variação ×2
  const acucar = leaves.find((l) => l.ingredientId === "acucar");
  assert.equal(acucar?.qty.toString(), "680"); // (200+100+40) × 2
  assert.equal(acucar?.unit, "g");
  const caixa = leaves.find((l) => l.ingredientId === "caixa");
  assert.equal(caixa?.qty.toString(), "20");
  assert.equal(caixa?.kind, "embalagem");
  assert.equal(leaves.length, 2);
});

test("custo incompleto sinalizado, nunca zero silencioso", () => {
  const node: RecipeCostNode = {
    recipeId: "incompleta",
    yieldQty: 10,
    yieldUnit: "un",
    gasCost: 1,
    sections: [
      {
        kind: "massa",
        items: [ing("farinha", 500, "g", "g", "0.004"), ing("castanha", 100, "g", "g", null)],
      },
    ],
  };
  const r = computeRecipeCost(node);
  assert.equal(r.isComplete, false);
  assert.deepEqual(r.missingIngredientIds, ["castanha"]);
  assert.equal(r.sectionSubtotals[0].items[1].cost, null);
  assert.equal(r.totalCost.format(2), "3.00"); // 2,00 conhecido + 1,00 gás, sinalizado

  // Incompleto do componente propaga para a mãe
  const mae: RecipeCostNode = {
    recipeId: "mae2",
    yieldQty: 1,
    yieldUnit: "un",
    sections: [
      {
        kind: "recheio",
        items: [
          {
            type: "receita",
            componentRecipeId: "incompleta",
            componentVersionId: "v1",
            qty: 5,
            unit: "un",
            component: node,
          },
        ],
      },
    ],
  };
  const r2 = computeRecipeCost(mae);
  assert.equal(r2.isComplete, false);
  assert.deepEqual(r2.missingIngredientIds, ["castanha"]);
});

test("risco de duplicidade de embalagem (item + custo manual)", () => {
  const base: RecipeCostNode = {
    recipeId: "emb",
    yieldQty: 10,
    yieldUnit: "un",
    sections: [
      {
        kind: "embalagem",
        items: [ing("caixa", 10, "un", "un", "0.80", { kind: "embalagem" })],
      },
    ],
  };
  assert.equal(computeRecipeCost({ ...base, packagingCost: 5 }).packagingDuplicateRisk, true);
  assert.equal(computeRecipeCost({ ...base, packagingCost: 0 }).packagingDuplicateRisk, false);
  assert.equal(
    computeRecipeCost({ ...base, packagingCost: 5, sections: [] }).packagingDuplicateRisk,
    false,
  );
});

test("regressão brownie: 41,69 ÷ 15, 99% e 500%, margem 49,75", () => {
  const brownie = (markupPct: number): RecipeCostNode => ({
    recipeId: "brownie-legado",
    name: "Brownie recheado",
    yieldQty: 15,
    yieldUnit: "un",
    packagingCost: "1.69",
    gasCost: 2,
    energyCost: "1.50",
    laborMinutes: 60,
    laborRate: 16,
    markupPct,
    sections: [
      { kind: "massa", items: [ing("massa-base", 900, "g", "g", "0.01")] }, // 9,00
      { kind: "recheio", items: [ing("recheio-base", 575, "g", "g", "0.02")] }, // 11,50
    ],
  });
  const r99 = computeRecipeCost(brownie(99));
  assert.equal(r99.sectionSubtotals[0].subtotal.format(2), "9.00");
  assert.equal(r99.sectionSubtotals[1].subtotal.format(2), "11.50");
  assert.equal(r99.totalCost.format(2), "41.69");
  assert.equal(r99.unitCost.format(2), "2.78");
  assert.equal(r99.suggestedUnit.format(2), "5.53");
  assert.equal(r99.suggestedTotal.format(2), "82.96");
  assert.equal(r99.marginPct.format(2), "49.75");

  const r500 = computeRecipeCost(brownie(500));
  assert.equal(r500.suggestedUnit.format(2), "16.68");

  // API numérica de pricing.ts continua idêntica
  const uc = unitCost(41.69, 15);
  assert.equal(round2(uc), 2.78);
  assert.equal(round2(priceFromMarkupPct(uc, 99)), 5.53);
  assert.equal(round2(priceFromMarkupPct(41.69, 99)), 82.96);
  assert.equal(round2(priceFromMarkupPct(uc, 500)), 16.68);
  assert.equal(round2(marginPctFromMarkupPct(99)), 49.75);
  assert.throws(() => computeRecipeCost(brownie(501)), /porcentagem_fora_da_faixa/);
});
