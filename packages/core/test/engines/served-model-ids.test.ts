import { describe, expect, test } from "bun:test";

import {
  modelHostServedModelIds,
  servedModelFlagValuesFromExtraArgs,
} from "../../src/engines/served-model-ids.js";

describe("servedModelFlagValuesFromExtraArgs", () => {
  test("reads --alias, -a and repeatable --served-model-name in both forms", () => {
    expect(
      servedModelFlagValuesFromExtraArgs([
        "--alias",
        "one",
        "-a=two",
        "--served-model-name",
        "three",
        "--served-model-name=four",
        "--ctx-size",
        "4096",
      ]),
    ).toEqual(["one", "two", "three", "four"]);
  });

  test("a trailing flag with no value declares nothing", () => {
    expect(servedModelFlagValuesFromExtraArgs(["--ctx-size", "4096", "--alias"])).toEqual([]);
    expect(servedModelFlagValuesFromExtraArgs(["--served-model-name"])).toEqual([]);
  });

  test("an empty inline value declares nothing and does not consume the next token", () => {
    expect(servedModelFlagValuesFromExtraArgs(["--alias=", "stray"])).toEqual([]);
    expect(servedModelFlagValuesFromExtraArgs(["--served-model-name=", "-a", "kept"])).toEqual([
      "kept",
    ]);
  });

  test("a next token that is itself a flag is not taken as the value", () => {
    expect(servedModelFlagValuesFromExtraArgs(["--alias", "--ctx-size", "4096"])).toEqual([]);
    expect(servedModelFlagValuesFromExtraArgs(["-a", "-a", "kept"])).toEqual(["kept"]);
    expect(servedModelFlagValuesFromExtraArgs(["--served-model-name", "--alias", "kept"])).toEqual([
      "kept",
    ]);
  });

  test("a consumed value is never read back as a flag", () => {
    expect(servedModelFlagValuesFromExtraArgs(["--alias", "x", "--alias", "y"])).toEqual([
      "x",
      "y",
    ]);
  });

  test("folds '_' into '-' in long option names only, as llama.cpp does", () => {
    expect(
      servedModelFlagValuesFromExtraArgs([
        "--served_model_name",
        "sep",
        "--served_model_name=inline",
      ]),
    ).toEqual(["sep", "inline"]);
  });

  test("never folds a value", () => {
    expect(servedModelFlagValuesFromExtraArgs(["--alias", "my_model"])).toEqual(["my_model"]);
    expect(servedModelFlagValuesFromExtraArgs(["--alias=my_model"])).toEqual(["my_model"]);
  });

  test("does not match a flag name that merely starts with a served-id flag", () => {
    expect(
      servedModelFlagValuesFromExtraArgs(["--aliases", "x", "--served-model-names=y", "-ab", "z"]),
    ).toEqual([]);
  });
});

describe("modelHostServedModelIds", () => {
  const rel = "org/Model-GGUF/model-Q4_K_M.gguf";

  test("lists rel, basename, then llamacpp served-name ids, deduped in order", () => {
    expect(
      modelHostServedModelIds({
        engine: "llamacpp",
        hostedModels: [{ rel }],
        extraArgs: ["--alias", "chat", "--served-model-name=model-Q4_K_M.gguf", "-a", "chat"],
      }),
    ).toEqual([rel, "model-Q4_K_M.gguf", "chat"]);
  });

  test("ignores served-name flags for engines that do not honour them", () => {
    for (const engine of ["omlx", "strata", "kapitsa", "libosmos"] as const) {
      expect(
        modelHostServedModelIds({
          engine,
          hostedModels: [{ rel }],
          extraArgs: ["--alias", "chat", "--served-model-name", "served"],
        }),
      ).toEqual([rel, "model-Q4_K_M.gguf"]);
    }
  });

  test("returns nothing without a hosted model", () => {
    expect(
      modelHostServedModelIds({ engine: "llamacpp", hostedModels: [], extraArgs: ["-a", "x"] }),
    ).toEqual([]);
  });
});
