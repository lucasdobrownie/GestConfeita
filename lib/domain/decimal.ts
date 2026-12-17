/**
 * Decimal exato para dinheiro/quantidades da Fase 2.
 *
 * Implementação: racional imutável com BigInt (numerador/denominador
 * normalizados por mdc). Nenhuma operação passa por ponto flutuante:
 * 0.1 + 0.2 === 0.3, divisões como 41.69 / 15 ficam exatas até a
 * exibição, e o arredondamento acontece só em format()/round2 (half-up).
 *
 * - Dec.from(number) usa a representação decimal curta do número
 *   (String(2.675) === "2.675"), recuperando o valor digitado.
 * - Dec.from(string) aceita "12", "12.34", "12,34", "-0.5", "1e-3"
 *   (formato do numeric do Postgres e entrada pt-BR simples).
 * - format(places) arredonda half-up (meio para longe de zero, simétrico:
 *   2.675 -> "2.68", -2.675 -> "-2.68").
 * - toString() devolve decimal exato quando a fração termina; frações
 *   periódicas (1/3) saem com 10 casas half-up, sem zeros à direita —
 *   sempre uma string numérica válida para gravar em numeric.
 */

export type DecimalInput = number | string | Dec;

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const r = x % y;
    x = y;
    y = r;
  }
  return x === 0n ? 1n : x;
}

const DECIMAL_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

export class Dec {
  /** Numerador (com sinal) e denominador (> 0), já reduzidos. */
  readonly num: bigint;
  readonly den: bigint;

  private constructor(num: bigint, den: bigint) {
    if (den === 0n) throw new Error("divisao_por_zero");
    let n = num;
    let d = den;
    if (d < 0n) {
      d = -d;
      n = -n;
    }
    if (n === 0n) {
      d = 1n;
    } else {
      const g = gcd(n, d);
      n /= g;
      d /= g;
    }
    this.num = n;
    this.den = d;
    Object.freeze(this);
  }

  static from(value: DecimalInput): Dec {
    if (value instanceof Dec) return value;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new Error("decimal_invalido");
      return Dec.parse(String(value));
    }
    if (typeof value === "string") {
      const s = value.trim();
      // Entrada pt-BR simples: vírgula decimal sem ponto ("12,34").
      const normalized = s.includes(",") && !s.includes(".") ? s.replace(",", ".") : s;
      return Dec.parse(normalized);
    }
    throw new Error("decimal_invalido");
  }

  private static parse(s: string): Dec {
    if (!DECIMAL_RE.test(s)) throw new Error("decimal_invalido");
    let mantissa = s;
    let exponent = 0;
    const eIdx = s.search(/[eE]/);
    if (eIdx >= 0) {
      mantissa = s.slice(0, eIdx);
      exponent = Number.parseInt(s.slice(eIdx + 1), 10);
    }
    const negative = mantissa.startsWith("-");
    const unsigned = mantissa.replace(/^[+-]/, "");
    const [intPart = "0", fracPart = ""] = unsigned.split(".");
    let num = BigInt((intPart || "0") + fracPart);
    let den = 10n ** BigInt(fracPart.length);
    if (exponent > 0) num *= 10n ** BigInt(exponent);
    if (exponent < 0) den *= 10n ** BigInt(-exponent);
    return new Dec(negative ? -num : num, den);
  }

  static zero(): Dec {
    return new Dec(0n, 1n);
  }

  static one(): Dec {
    return new Dec(1n, 1n);
  }

  add(other: DecimalInput): Dec {
    const o = Dec.from(other);
    return new Dec(this.num * o.den + o.num * this.den, this.den * o.den);
  }

  sub(other: DecimalInput): Dec {
    const o = Dec.from(other);
    return new Dec(this.num * o.den - o.num * this.den, this.den * o.den);
  }

  mul(other: DecimalInput): Dec {
    const o = Dec.from(other);
    return new Dec(this.num * o.num, this.den * o.den);
  }

  div(other: DecimalInput): Dec {
    const o = Dec.from(other);
    if (o.num === 0n) throw new Error("divisao_por_zero");
    return new Dec(this.num * o.den, this.den * o.num);
  }

  neg(): Dec {
    return new Dec(-this.num, this.den);
  }

  abs(): Dec {
    return this.num < 0n ? this.neg() : this;
  }

  /** -1, 0 ou 1. */
  cmp(other: DecimalInput): -1 | 0 | 1 {
    const o = Dec.from(other);
    const left = this.num * o.den;
    const right = o.num * this.den;
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  }

  equals(other: DecimalInput): boolean {
    return this.cmp(other) === 0;
  }

  isZero(): boolean {
    return this.num === 0n;
  }

  isNegative(): boolean {
    return this.num < 0n;
  }

  isPositive(): boolean {
    return this.num > 0n;
  }

  /** Menor inteiro ≥ valor (embalagens inteiras na reposição). */
  ceil(): Dec {
    const q = this.num / this.den; // trunca em direção a zero
    const r = this.num % this.den;
    return new Dec(r !== 0n && this.num > 0n ? q + 1n : q, 1n);
  }

  /** Maior inteiro ≤ valor. */
  floor(): Dec {
    const q = this.num / this.den;
    const r = this.num % this.den;
    return new Dec(r !== 0n && this.num < 0n ? q - 1n : q, 1n);
  }

  toNumber(): number {
    return Number(this.num) / Number(this.den);
  }

  /**
   * Arredonda half-up (meio para longe de zero) com `places` casas fixas.
   * Ex.: Dec.from("2.675").format(2) === "2.68"; format(0) de "2.5" === "3".
   */
  format(places = 2): string {
    if (!Number.isInteger(places) || places < 0 || places > 100) {
      throw new Error("decimal_invalido");
    }
    const scale = 10n ** BigInt(places);
    const scaledNum = this.num * scale;
    let quotient = scaledNum / this.den; // BigInt trunca em direção a zero
    const remainder = scaledNum % this.den;
    const twiceRemainder = (remainder < 0n ? -remainder : remainder) * 2n;
    if (twiceRemainder >= this.den) {
      quotient += scaledNum < 0n ? -1n : 1n;
    }
    const negative = quotient < 0n;
    const digits = (negative ? -quotient : quotient).toString().padStart(places + 1, "0");
    const intPart = places === 0 ? digits : digits.slice(0, -places);
    const fracPart = places === 0 ? "" : `.${digits.slice(-places)}`;
    return `${negative ? "-" : ""}${intPart}${fracPart}`;
  }

  /** Decimal exato se terminar; senão 10 casas half-up, sem zeros à direita. */
  toString(): string {
    // A fração reduzida termina sse o denominador só tem fatores 2 e 5.
    let d = this.den;
    while (d % 2n === 0n) d /= 2n;
    while (d % 5n === 0n) d /= 5n;
    if (d === 1n) {
      // Menor nº de casas que representa o valor exatamente.
      for (let places = 0; places <= 100; places++) {
        if ((this.num * 10n ** BigInt(places)) % this.den === 0n) {
          return trimZeros(this.format(places));
        }
      }
    }
    return trimZeros(this.format(10));
  }

  toJSON(): string {
    return this.toString();
  }
}

function trimZeros(s: string): string {
  if (!s.includes(".")) return s;
  return s.replace(/0+$/, "").replace(/\.$/, "") || "0";
}
