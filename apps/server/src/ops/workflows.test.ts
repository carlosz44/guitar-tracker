import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const workflowsDir = fileURLToPath(new URL("../../../../.github/workflows/", import.meta.url));

interface Step {
  name?: string;
  uses?: string;
  run?: string;
}
interface Job {
  needs?: string | string[];
  uses?: string;
  with?: Record<string, string | boolean>;
  secrets?: Record<string, string>;
  permissions?: Record<string, string>;
  services?: Record<string, { image: string }>;
  steps?: Step[];
}
interface Workflow {
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
}

function load(name: string) {
  return parse(readFileSync(`${workflowsDir}${name}`, "utf8")) as Workflow;
}

const deploy = load("deploy.yml");
const ci = load("ci.yml");

function job(workflow: Workflow, name: string): Job {
  const found = workflow.jobs[name];
  if (!found) throw new Error(`job ${name} missing`);
  return found;
}

const deployJob = job(deploy, "deploy");
const config = String(deployJob.with?.config ?? "")
  .trim()
  .split("\n");

describe("workflows", () => {
  it("AC-9: never run on pull_request_target", () => {
    for (const file of readdirSync(workflowsDir)) {
      expect(Object.keys(load(file).on), file).not.toContain("pull_request_target");
    }
  });

  it("AC-9: deploy runs only on push to main or manual dispatch", () => {
    expect(deploy.on).toEqual({ push: { branches: ["main"] }, workflow_dispatch: null });
  });

  it("AC-9: lint, typecheck and tests (against Postgres 19) gate the build", () => {
    expect(job(deploy, "test").uses).toBe("./.github/workflows/ci.yml");
    expect(ci.on).toHaveProperty("workflow_call");
    const test = job(ci, "test");
    expect(test.services?.postgres?.image).toBe("postgres:19-alpine");
    const commands = test.steps?.map((step) => step.run) ?? [];
    for (const command of ["pnpm lint", "pnpm typecheck", "pnpm test"]) {
      expect(commands).toContain(command);
    }
  });

  it("009 AC-1: builds and deploys through infra-home's workflow only after the tests pass", () => {
    expect(deployJob.needs).toBe("test");
    expect(deployJob.uses).toBe("carlosz44/infra-home/.github/workflows/deploy.yml@main");
    expect(deployJob.with?.app).toBe("guitar-tracker");
    expect(deployJob.with?.["compose-file"]).toBe("deploy/compose.prod.yml");
  });

  it("009 AC-1: deploys only once the DEPLOY_ENABLED repo variable is true", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expressions, not JS templates.
    expect(deployJob.with?.deploy).toBe("${{ vars.DEPLOY_ENABLED == 'true' }}");
  });

  it("passes the deploy secrets by name and nothing else", () => {
    const names = [
      "APP_URL",
      "DEPLOY_HOST",
      "DEPLOY_KNOWN_HOSTS",
      "DEPLOY_SSH_KEY",
      "DOCKERHUB_TOKEN",
      "DOCKERHUB_USERNAME",
      "ENV_FILE",
      "TS_AUDIENCE",
      "TS_CLIENT_ID",
    ];
    expect(Object.keys(deployJob.secrets ?? {}).sort()).toEqual(names);
    for (const name of names) {
      expect(deployJob.secrets?.[name]).toBe(`\${{ secrets.${name} }}`);
    }
  });

  it("passes CI only the Docker Hub secrets its Postgres services pull with", () => {
    expect(job(deploy, "test").secrets).toEqual({
      DOCKERHUB_USERNAME: `\${{ secrets.DOCKERHUB_USERNAME }}`,
      DOCKERHUB_TOKEN: `\${{ secrets.DOCKERHUB_TOKEN }}`,
    });
  });

  it("scopes tokens: the deploy job may push packages and request an OIDC token for the tailnet", () => {
    expect(deploy.permissions).toEqual({ contents: "read" });
    expect(ci.permissions).toEqual({ contents: "read" });
    expect(deployJob.permissions).toEqual({
      contents: "read",
      packages: "write",
      "id-token": "write",
    });
  });

  it("writes the production runtime config and the monthly LLM budget from the repo variable", () => {
    expect(config).toEqual([
      "NODE_ENV=production",
      "LOG_LEVEL=info",
      "PORT=3000",
      "DEFAULT_TIMEZONE=America/Lima",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expressions, not JS templates.
      "LLM_MONTHLY_BUDGET_USD=${{ vars.LLM_MONTHLY_BUDGET_USD || '10' }}",
    ]);
  });
});
