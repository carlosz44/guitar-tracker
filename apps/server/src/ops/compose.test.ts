import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));

interface Service {
  image: string;
  command: string[];
  mem_limit: string;
  environment?: Record<string, string>;
  logging: { driver: string; options: Record<string, string> };
  networks?: Record<string, unknown> | string[];
  ports?: unknown[];
  profiles?: string[];
  depends_on?: Record<string, { condition: string }>;
  healthcheck?: { test: string[] };
}

const compose = parse(readFileSync(`${repoRoot}deploy/compose.prod.yml`, "utf8"), {
  merge: true,
}) as { name: string; services: Record<string, Service>; networks?: Record<string, unknown> };
const { api, worker, db, migrate, backup } = compose.services as Record<
  "api" | "worker" | "db" | "migrate" | "backup",
  Service
>;

describe("deploy/compose.prod.yml", () => {
  it("runs the guitar-tracker project: api, worker, db and two deploy hooks", () => {
    expect(compose.name).toBe("guitar-tracker");
    expect(Object.keys(compose.services).sort()).toEqual([
      "api",
      "backup",
      "db",
      "migrate",
      "worker",
    ]);
  });

  it("009 AC-2: migrate and backup are deploy hooks that a plain up never starts", () => {
    expect(migrate?.profiles).toEqual(["deploy"]);
    expect(backup?.profiles).toEqual(["deploy"]);
    expect(migrate?.command).toEqual(["node", "apps/server/dist/migrate.js"]);
    expect(backup?.command).toEqual(["node", "apps/server/dist/backup-now.js"]);
    for (const service of [api, worker, db]) {
      expect(service?.profiles).toBeUndefined();
    }
  });

  it("AC-11: caps memory at api 256 MiB, worker 384 MiB and db 256 MiB, hooks 256 MiB", () => {
    expect([api?.mem_limit, worker?.mem_limit, db?.mem_limit]).toEqual(["256m", "384m", "256m"]);
    expect([migrate?.mem_limit, backup?.mem_limit]).toEqual(["256m", "256m"]);
  });

  it("AC-11: sizes the Node heaps below the container limits", () => {
    expect(api?.environment?.NODE_OPTIONS).toBe("--max-old-space-size=192");
    expect(worker?.environment?.NODE_OPTIONS).toBe("--max-old-space-size=160");
  });

  it("AC-11: every container logs to json-file with max-size 10m and max-file 3", () => {
    for (const [name, service] of Object.entries(compose.services)) {
      expect(service.logging, name).toEqual({
        driver: "json-file",
        options: { "max-size": "10m", "max-file": "3" },
      });
    }
  });

  it("AC-12: only api publishes a port, 3001 on the host for the proxy", () => {
    expect(api?.ports).toEqual(["3001:3000"]);
    for (const [name, service] of Object.entries(compose.services)) {
      if (name !== "api") expect(service.ports, name).toBeUndefined();
    }
  });

  it("AC-12: joins no network outside the project", () => {
    expect(compose.networks).toBeUndefined();
    for (const [name, service] of Object.entries(compose.services)) {
      expect(service.networks, name).toBeUndefined();
    }
  });

  it("starts api, worker and the hooks from the same image, after the database is healthy", () => {
    expect(api?.command).toEqual(["node", "apps/server/dist/api.js"]);
    expect(worker?.command).toEqual(["node", "apps/server/dist/worker.js"]);
    for (const service of [api, worker, migrate, backup]) {
      expect(service?.image).toBe(api?.image);
      expect(service?.depends_on).toEqual({ db: { condition: "service_healthy" } });
    }
  });

  it("reports the database healthy only once Postgres accepts TCP connections", () => {
    expect(db?.healthcheck?.test.join(" ")).toContain("pg_isready -h 127.0.0.1");
  });
});
