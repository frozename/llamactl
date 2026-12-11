import { resolve, sep } from "node:path";

const consumerDir = import.meta.dir;
const vendorPrefix = `${resolve(consumerDir, "../../../vendor/cell")}${sep}`;
const tsc = Bun.spawnSync(["bunx", "tsc", "--noEmit", "-p", "tsconfig.json"], {
  cwd: consumerDir,
  stdout: "pipe",
  stderr: "pipe",
});

const output = `${tsc.stdout.toString()}\n${tsc.stderr.toString()}`;
const errors = output.split("\n").filter((line) => /error TS\d+/.test(line));
const ownErrors = errors.filter((line) => {
  const file = /^(.+)\(\d+,\d+\): error TS\d+:/.exec(line)?.[1];
  return file === undefined || !resolve(consumerDir, file).startsWith(vendorPrefix);
});

if (ownErrors.length > 0 || (tsc.exitCode !== 0 && errors.length === 0)) {
  process.stderr.write(output);
  process.exit(1);
}

process.stdout.write(
  `cell consumer typecheck: clean (${errors.length} vendored-source error(s) ignored)\n`,
);
