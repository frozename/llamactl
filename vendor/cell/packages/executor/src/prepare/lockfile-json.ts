const maxDepth = 64;
const forbiddenKeys = new Set(["__proto__", "constructor", "prototype"]);
const whitespace = /^[ \t\r\n]$/u;
const controlEscape = /^u00[01][\da-f]$/iu;
// Unicode mode treats a valid surrogate pair as one code point outside this range.
const loneSurrogate = /[\uD800-\uDFFF]/u;

interface ParsedLockfileJson {
  readonly value: unknown;
  readonly versionToken: string | undefined;
  readonly configToken: string | undefined;
}

export type ObjectKeyOrder = (object: Readonly<Record<string, unknown>>) => readonly string[];

class DependencyJsonParser {
  private at = 0;
  private versionToken: string | undefined;
  private configToken: string | undefined;
  private readonly digits = /\d+/uy;
  private readonly source: string;
  private readonly lockfile: boolean;
  private readonly keyOrder: WeakMap<object, readonly string[]> | undefined;

  constructor(
    source: string,
    dialect: "lockfile" | "manifest",
    keyOrder?: WeakMap<object, readonly string[]>,
  ) {
    this.source = source;
    this.lockfile = dialect === "lockfile";
    this.keyOrder = keyOrder;
  }

  parse(): ParsedLockfileJson {
    const value = this.value(0);
    this.skipWhitespace();
    if (this.at !== this.source.length) throw this.invalid();
    return { value, versionToken: this.versionToken, configToken: this.configToken };
  }

  private invalid(): SyntaxError {
    return new SyntaxError("Invalid dependency input JSON");
  }

  private skipWhitespace(): void {
    while (whitespace.test(this.source.charAt(this.at))) this.at += 1;
  }

  private take(token: string): boolean {
    this.skipWhitespace();
    if (!this.source.startsWith(token, this.at)) return false;
    this.at += token.length;
    return true;
  }

  private expect(token: string): void {
    if (!this.take(token)) throw this.invalid();
  }

  private value(depth: number): unknown {
    this.skipWhitespace();
    const start = this.source[this.at];
    if (start === "{" || start === "[") {
      if (depth >= maxDepth) throw this.invalid();
      this.at += 1;
      return start === "{" ? this.object(depth + 1) : this.array(depth + 1);
    }
    if (start === '"') return this.string();
    if (this.take("true")) return true;
    if (this.take("false")) return false;
    if (this.take("null")) return null;
    return this.number();
  }

  private readDigits(): void {
    this.digits.lastIndex = this.at;
    if (!this.digits.test(this.source)) throw this.invalid();
    this.at = this.digits.lastIndex;
  }

  private number(): number {
    const start = this.at;
    if (this.source[this.at] === "-") this.at += 1;
    if (this.source[this.at] === "0") this.at += 1;
    else this.readDigits();
    if (this.source[this.at] === ".") {
      this.at += 1;
      this.readDigits();
    }
    const exponent = this.source[this.at];
    if (exponent === "e" || exponent === "E") {
      this.at += 1;
      const sign = this.source[this.at];
      if (sign === "+" || sign === "-") this.at += 1;
      this.readDigits();
    }
    return Number(this.source.slice(start, this.at));
  }

  private object(depth: number): Record<string, unknown> {
    if (this.take("}")) return {};
    const entries = new Map<string, unknown>();
    do {
      const key = this.string();
      if ((this.lockfile && forbiddenKeys.has(key)) || entries.has(key)) throw this.invalid();
      this.expect(":");
      entries.set(key, this.propertyValue(depth, key));
      if (this.take("}")) break;
      this.expect(",");
    } while (!this.lockfile || !this.take("}"));
    const object = Object.fromEntries(entries);
    this.keyOrder?.set(object, [...entries.keys()]);
    return object;
  }

  private propertyValue(depth: number, key: string): unknown {
    this.skipWhitespace();
    const start = this.at;
    const value = this.value(depth);
    if (this.lockfile && depth === 1) {
      if (key === "lockfileVersion") this.versionToken = this.source.slice(start, this.at);
      if (key === "configVersion") this.configToken = this.source.slice(start, this.at);
    }
    return value;
  }

  private array(depth: number): unknown[] {
    const array: unknown[] = [];
    if (this.take("]")) return array;
    do {
      array.push(this.value(depth));
      if (this.take("]")) break;
      this.expect(",");
    } while (!this.lockfile || !this.take("]"));
    return array;
  }

  private decodeString(start: number): string {
    // Decode only this token so duplicate detection sees the same key after JSON escapes.
    const token: unknown = JSON.parse(this.source.slice(start, this.at));
    if (typeof token !== "string" || (this.lockfile && loneSurrogate.test(token))) {
      throw this.invalid();
    }
    return token;
  }

  private string(): string {
    this.expect('"');
    const start = this.at - 1;
    while (this.at < this.source.length) {
      const char = this.source[this.at];
      this.at += 1;
      if (char === '"') return this.decodeString(start);
      if (char === "\\") {
        if (this.lockfile && controlEscape.test(this.source.slice(this.at, this.at + 5))) {
          throw this.invalid();
        }
        this.at += 1;
      }
    }
    throw this.invalid();
  }
}

export function parseLockfileJson(source: string): ParsedLockfileJson {
  return new DependencyJsonParser(source, "lockfile").parse();
}

export function parseManifestJson(source: string): { value: unknown; keysOf: ObjectKeyOrder } {
  const keyOrder = new WeakMap<object, readonly string[]>();
  const { value } = new DependencyJsonParser(source, "manifest", keyOrder).parse();
  // Bun resolves selector collisions in source order, even for integer-like package names.
  return { value, keysOf: (object) => keyOrder.get(object) ?? [] };
}
