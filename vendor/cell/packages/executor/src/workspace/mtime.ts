export function paxMilliseconds(value: string): bigint {
  const negative = value.startsWith("-");
  const unsigned = negative ? value.slice(1) : value;
  const parts = unsigned.split(".");
  const [seconds = "", fraction = ""] = parts;
  if (
    parts.length > 2 ||
    !/^\d+$/u.test(seconds) ||
    (parts.length === 2 && !/^\d+$/u.test(fraction))
  ) {
    throw new Error("Invalid PAX timestamp");
  }
  const milliseconds = BigInt(seconds) * 1000n + BigInt(fraction.padEnd(3, "0").slice(0, 3));
  return negative ? -milliseconds : milliseconds;
}
