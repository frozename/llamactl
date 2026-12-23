import { describe, expect, test } from "bun:test";

import type { ServiceDeployment } from "../src/runtime/backend.js";

import { K8S_ANNOTATION_KEYS, K8S_LABEL_KEYS } from "../src/runtime/kubernetes/labels.js";
import {
  pvcNameFor,
  secretNameFor,
  translateToDeployment,
} from "../src/runtime/kubernetes/translate-deployment.js";

/**
 * Edge-behaviour pins for the k8s deployment translator, beyond the
 * happy-path cases in `translate-deployment.test.ts`. Each case here
 * exists because a plausible mutation of the corresponding production
 * branch would otherwise ship silently: 63-char label cap, probe
 * argv stripping + floor() timing + empty-argv skip, volume-name
 * fallback symmetry, configMap-only PVC suppression, secret base64
 * defaults, and protocol upper-casing / defaults on both container
 * and Service ports.
 */

function spec(overrides: Partial<ServiceDeployment> = {}): ServiceDeployment {
  return {
    name: "svc-a",
    image: { repository: "repo", tag: "1.0.0" },
    specHash: "h1",
    ...overrides,
  };
}

const OPTS = { namespace: "ns", compositeName: "comp", resolvedSecrets: {} } as const;

describe("label cap — k8s 63-char label value limit", () => {
  test("64-char label value truncated to first 63 chars", () => {
    const value64 = "a".repeat(64);
    const { deployment, service, secret, pvc } = translateToDeployment(
      spec({
        ports: [{ containerPort: 8000 }],
        volumes: [{ hostPath: "/d", containerPath: "/d" }],
        secrets: { K: { ref: "env:K" } },
        labels: { "llamactl.io/spec-hash-like": value64 },
      }),
      { ...OPTS, resolvedSecrets: { K: "v" } },
    );
    const key = "llamactl.io/spec-hash-like";
    expect(deployment.metadata?.labels?.[key]).toBe("a".repeat(63));
    // The cap applies at emission to every resource that carries the
    // shared label map.
    expect(service?.metadata?.labels?.[key]).toBe("a".repeat(63));
    expect(secret?.metadata?.labels?.[key]).toBe("a".repeat(63));
    expect(pvc?.metadata?.labels?.[key]).toBe("a".repeat(63));
  });

  test("values at or below 63 chars pass through untouched", () => {
    const value63 = "b".repeat(63);
    const value62 = "c".repeat(62);
    const { deployment } = translateToDeployment(
      spec({
        labels: {
          "exact-63": value63,
          "under-62": value62,
        },
      }),
      OPTS,
    );
    const labels = deployment.metadata?.labels ?? {};
    expect(labels["exact-63"]).toBe(value63);
    expect(labels["under-62"]).toBe(value62);
  });

  test("pod-template labels get the same cap as metadata labels", () => {
    const { deployment } = translateToDeployment(
      spec({ labels: { "llamactl.io/big": "x".repeat(64) } }),
      OPTS,
    );
    expect(deployment.spec?.template.metadata?.labels?.["llamactl.io/big"]).toBe("x".repeat(63));
  });

  test("instance label joins composite and service name (61 chars, under the cap)", () => {
    const { deployment } = translateToDeployment(spec({ name: "n".repeat(30), labels: {} }), {
      ...OPTS,
      compositeName: "c".repeat(30),
    });
    const instance = `${"c".repeat(30)}-${"n".repeat(30)}`;
    expect(instance.length).toBe(61);
    expect(deployment.metadata?.labels?.[K8S_LABEL_KEYS.instance]).toBe(instance);
  });
});

describe("probe edges — CMD/CMD-SHELL stripping, floor timing, empty argv", () => {
  test("CMD-SHELL test array: leading runner tag dropped, rest kept verbatim", () => {
    const { deployment } = translateToDeployment(
      spec({
        healthcheck: { test: ["CMD-SHELL", "curl -f http://x/health || exit 1"] },
      }),
      OPTS,
    );
    expect(deployment.spec?.template.spec?.containers[0]?.livenessProbe?.exec?.command).toEqual([
      "curl -f http://x/health || exit 1",
    ]);
  });

  test("single-element ['CMD'] test → probe skipped entirely (no livenessProbe key)", () => {
    const { deployment } = translateToDeployment(spec({ healthcheck: { test: ["CMD"] } }), OPTS);
    const container = deployment.spec?.template.spec?.containers[0];
    expect(container?.livenessProbe).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(container ?? {}, "livenessProbe")).toBe(false);
  });

  test("timing fields floor() to seconds — 1500ms → 1, 3900ms → 3", () => {
    const { deployment } = translateToDeployment(
      spec({
        healthcheck: {
          test: ["CMD", "true"],
          intervalMs: 1_500,
          timeoutMs: 3_900,
        },
      }),
      OPTS,
    );
    const probe = deployment.spec?.template.spec?.containers[0]?.livenessProbe;
    expect(probe?.periodSeconds).toBe(1);
    expect(probe?.timeoutSeconds).toBe(3);
  });

  test("intervalMs: 0 is emitted as periodSeconds 0 (defined, not defaulted)", () => {
    const { deployment } = translateToDeployment(
      spec({ healthcheck: { test: ["CMD", "true"], intervalMs: 0 } }),
      OPTS,
    );
    const probe = deployment.spec?.template.spec?.containers[0]?.livenessProbe;
    expect(probe?.periodSeconds).toBe(0);
    expect(Object.prototype.hasOwnProperty.call(probe ?? {}, "periodSeconds")).toBe(true);
  });

  test("unset timing fields stay absent from the probe object", () => {
    const { deployment } = translateToDeployment(
      spec({ healthcheck: { test: ["CMD", "true"], retries: 2 } }),
      OPTS,
    );
    const probe = deployment.spec?.template.spec?.containers[0]?.livenessProbe;
    expect(probe?.failureThreshold).toBe(2);
    expect(Object.prototype.hasOwnProperty.call(probe ?? {}, "periodSeconds")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(probe ?? {}, "timeoutSeconds")).toBe(false);
  });

  test("startPeriodMs is ignored — no startupProbe, no periodSeconds mapping", () => {
    const { deployment } = translateToDeployment(
      spec({
        healthcheck: {
          test: ["CMD", "true"],
          startPeriodMs: 30_000,
        },
      }),
      OPTS,
    );
    const container = deployment.spec?.template.spec?.containers[0];
    const probe = container?.livenessProbe;
    expect(probe?.exec?.command).toEqual(["true"]);
    expect(probe?.periodSeconds).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(probe ?? {}, "periodSeconds")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(container ?? {}, "startupProbe")).toBe(false);
  });

  test("no healthcheck → no livenessProbe key on the container", () => {
    const { deployment } = translateToDeployment(spec(), OPTS);
    const container = deployment.spec?.template.spec?.containers[0];
    expect(Object.prototype.hasOwnProperty.call(container ?? {}, "livenessProbe")).toBe(false);
  });
});

describe("volume edges — name fallbacks, mixed sources, PVC suppression", () => {
  test("empty volumes → no pod-template volumes key, no container volumeMounts key, null pvc", () => {
    const { deployment, pvc } = translateToDeployment(spec(), OPTS);
    const podSpec = deployment.spec?.template.spec;
    const container = podSpec?.containers[0];
    expect(pvc).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(podSpec ?? {}, "volumes")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(container ?? {}, "volumeMounts")).toBe(false);
  });

  test("configMap-only volumes suppress the PVC; mixed set emits one shared PVC", () => {
    const allConfigMap = translateToDeployment(
      spec({
        volumes: [{ configMap: { name: "cfg", data: {} }, containerPath: "/c" }],
      }),
      OPTS,
    );
    expect(allConfigMap.pvc).toBeNull();

    const mixed = translateToDeployment(
      spec({
        volumes: [
          { configMap: { name: "cfg", data: {} }, containerPath: "/c" },
          { name: "store", containerPath: "/s" },
        ],
      }),
      OPTS,
    );
    expect(mixed.pvc?.metadata?.name).toBe("svc-a-data");
    const volumes = mixed.deployment.spec?.template.spec?.volumes ?? [];
    expect(volumes[0]?.persistentVolumeClaim).toBeUndefined();
    expect(volumes[1]?.persistentVolumeClaim?.claimName).toBe("svc-a-data");
  });

  test("explicit name on a configMap volume wins over the cfg-<i> fallback", () => {
    const { deployment } = translateToDeployment(
      spec({
        volumes: [
          {
            name: "my-cfg",
            configMap: { name: "cfg", data: {} },
            containerPath: "/c",
          },
        ],
      }),
      OPTS,
    );
    const podVolume = deployment.spec?.template.spec?.volumes?.[0];
    const mount = deployment.spec?.template.spec?.containers[0]?.volumeMounts?.[0];
    expect(podVolume?.name).toBe("my-cfg");
    expect(mount?.name).toBe("my-cfg");
  });

  test("synthetic fallbacks are positional: cfg-0 before a data-1 named slot", () => {
    const { deployment } = translateToDeployment(
      spec({
        volumes: [
          { configMap: { name: "cfg", data: {} }, containerPath: "/c" },
          { hostPath: "/d", containerPath: "/d" },
        ],
      }),
      OPTS,
    );
    const mounts = deployment.spec?.template.spec?.containers[0]?.volumeMounts ?? [];
    expect(mounts[0]?.name).toBe("cfg-0");
    expect(mounts[0]?.mountPath).toBe("/c");
    expect(mounts[1]?.name).toBe("data-1");
    expect(mounts[1]?.mountPath).toBe("/d");
  });

  test("hostPath volume mount uses containerPath, not the host path", () => {
    const { deployment } = translateToDeployment(
      spec({ volumes: [{ hostPath: "/host/only", containerPath: "/inside" }] }),
      OPTS,
    );
    const mount = deployment.spec?.template.spec?.containers[0]?.volumeMounts?.[0];
    expect(mount?.mountPath).toBe("/inside");
    expect(mount?.mountPath).not.toBe("/host/only");
  });

  test("configMap defaultMode: undefined stays absent from the volume source", () => {
    const { deployment } = translateToDeployment(
      spec({
        volumes: [
          {
            configMap: { name: "cfg", data: {}, defaultMode: undefined },
            containerPath: "/c",
          },
        ],
      }),
      OPTS,
    );
    const source = deployment.spec?.template.spec?.volumes?.[0]?.configMap;
    expect(source?.name).toBe("cfg");
    expect(Object.prototype.hasOwnProperty.call(source ?? {}, "defaultMode")).toBe(false);
  });

  test("readOnly: false is emitted (explicit false is not dropped)", () => {
    const { deployment } = translateToDeployment(
      spec({
        volumes: [{ name: "v", containerPath: "/v", readOnly: false }],
      }),
      OPTS,
    );
    const mount = deployment.spec?.template.spec?.containers[0]?.volumeMounts?.[0];
    expect(mount?.readOnly).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(mount ?? {}, "readOnly")).toBe(true);
  });
});

describe("secret edges — empty set, missing resolved values, encoding", () => {
  test("empty secrets record → null secret, no secretKeyRef env entries", () => {
    const { deployment, secret } = translateToDeployment(spec({ secrets: {} }), OPTS);
    expect(secret).toBeNull();
    const env = deployment.spec?.template.spec?.containers[0]?.env ?? [];
    expect(env.some((e) => e.valueFrom?.secretKeyRef !== undefined)).toBe(false);
  });

  test("resolved value missing for a declared key → empty string base64'd", () => {
    const { deployment, secret } = translateToDeployment(
      spec({ secrets: { TOKEN: { ref: "env:TOKEN" } } }),
      OPTS,
    );
    // Buffer.from("", "utf8") → "" in base64.
    expect(secret?.data?.["TOKEN"]).toBe("");
    const env = deployment.spec?.template.spec?.containers[0]?.env ?? [];
    expect(env[0]?.valueFrom?.secretKeyRef?.key).toBe("TOKEN");
  });

  test("multi-byte UTF-8 secret values round-trip through base64", () => {
    const value = "pässwörd-Ω-漢字";
    const { secret } = translateToDeployment(spec({ secrets: { PW: { ref: "env:PW" } } }), {
      ...OPTS,
      resolvedSecrets: { PW: value },
    });
    expect(secret?.data?.["PW"]).toBe(Buffer.from(value, "utf8").toString("base64"));
    expect(Buffer.from(secret?.data?.["PW"] ?? "", "base64").toString("utf8")).toBe(value);
  });

  test("each declared key gets its own secretKeyRef under <name>-secrets", () => {
    const { deployment } = translateToDeployment(
      spec({
        env: { PLAIN: "v" },
        secrets: {
          A: { ref: "env:A" },
          B: { ref: "keychain:svc/acct" },
        },
      }),
      { ...OPTS, resolvedSecrets: { A: "a", B: "b" } },
    );
    const env = deployment.spec?.template.spec?.containers[0]?.env ?? [];
    expect(env[0]).toEqual({ name: "PLAIN", value: "v" });
    expect(env[1]).toEqual({
      name: "A",
      valueFrom: { secretKeyRef: { name: "svc-a-secrets", key: "A" } },
    });
    expect(env[2]).toEqual({
      name: "B",
      valueFrom: { secretKeyRef: { name: "svc-a-secrets", key: "B" } },
    });
  });

  test("secret carries specHash annotation and taxonomy labels", () => {
    const { secret } = translateToDeployment(
      spec({ specHash: "h9", secrets: { K: { ref: "env:K" } } }),
      { ...OPTS, resolvedSecrets: { K: "v" } },
    );
    expect(secret?.metadata?.annotations?.[K8S_ANNOTATION_KEYS.specHash]).toBe("h9");
    expect(secret?.metadata?.labels?.[K8S_LABEL_KEYS.composite]).toBe("comp");
  });
});

describe("protocol edges — upper-casing and defaults on both surfaces", () => {
  test("unset protocol: container port omits it, Service defaults to TCP", () => {
    const { deployment, service } = translateToDeployment(
      spec({ ports: [{ containerPort: 5353 }] }),
      OPTS,
    );
    const containerPort = deployment.spec?.template.spec?.containers[0]?.ports?.[0];
    expect(containerPort?.containerPort).toBe(5353);
    expect(Object.prototype.hasOwnProperty.call(containerPort ?? {}, "protocol")).toBe(false);
    expect(service?.spec?.ports?.[0]?.protocol).toBe("TCP");
  });

  test("udp propagates to both container port and Service port as UDP", () => {
    const { deployment, service } = translateToDeployment(
      spec({
        ports: [{ containerPort: 5353, hostPort: 30535, protocol: "udp" }],
      }),
      OPTS,
    );
    expect(deployment.spec?.template.spec?.containers[0]?.ports?.[0]?.protocol).toBe("UDP");
    expect(service?.spec?.ports?.[0]).toMatchObject({
      port: 30535,
      targetPort: 5353,
      protocol: "UDP",
    });
  });

  test("mixed tcp/udp list: per-port protocols, none cross-contaminated", () => {
    const { deployment, service } = translateToDeployment(
      spec({
        ports: [
          { containerPort: 80, protocol: "tcp" },
          { containerPort: 53, protocol: "udp" },
        ],
      }),
      OPTS,
    );
    expect(deployment.spec?.template.spec?.containers[0]?.ports).toEqual([
      { containerPort: 80, protocol: "TCP" },
      { containerPort: 53, protocol: "UDP" },
    ]);
    expect(service?.spec?.ports?.map((p) => p.protocol)).toEqual(["TCP", "UDP"]);
  });

  test("empty ports → null service and no container ports key", () => {
    const { deployment, service } = translateToDeployment(spec({ ports: [] }), OPTS);
    expect(service).toBeNull();
    const container = deployment.spec?.template.spec?.containers[0];
    expect(Object.prototype.hasOwnProperty.call(container ?? {}, "ports")).toBe(false);
  });
});

describe("misc edges — command, name helpers, annotation mirroring", () => {
  test("empty command array is dropped (container command key stays absent)", () => {
    const { deployment } = translateToDeployment(spec({ command: [] }), OPTS);
    const container = deployment.spec?.template.spec?.containers[0];
    expect(Object.prototype.hasOwnProperty.call(container ?? {}, "command")).toBe(false);
  });

  test("pvcNameFor / secretNameFor derive <name>-data / <name>-secrets", () => {
    expect(pvcNameFor(spec({ name: "pg" }))).toBe("pg-data");
    expect(secretNameFor(spec({ name: "pg" }))).toBe("pg-secrets");
  });

  test("pod template annotations mirror the deployment specHash annotation", () => {
    const { deployment } = translateToDeployment(spec({ specHash: "mirror-me" }), OPTS);
    expect(deployment.spec?.template.metadata?.annotations?.[K8S_ANNOTATION_KEYS.specHash]).toBe(
      "mirror-me",
    );
  });
});
