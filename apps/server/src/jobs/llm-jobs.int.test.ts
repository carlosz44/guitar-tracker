import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { fakeClock } from "../clock";
import { llmDrafts, weeklyPlans } from "../db/schema";
import { LlmCallError, type LlmRequest, type LlmResponse } from "../llm/client";
import { MAX_FILE_WAITS } from "../llm/lesson-enrichment";
import { bodyOf, createTestApp, TEST_APP_URL } from "../test/app";
import { useTestDatabase } from "../test/db";
import { fakeLlm } from "../test/fake-llm";
import { enrichmentOutput, llmDeps, queueDraft } from "../test/llm";
import { seedFile, seedLesson, seedTopic } from "../test/seed";
import { createSignedInUser } from "../test/session";
import { type Boss, createBoss, QUEUES } from "./boss";
import { registerLlmJobs } from "./llm-jobs";

const { db, truncateAll } = useTestDatabase();
const clock = fakeClock("2026-10-01T15:00:00Z");
const { app, auth, jobs } = createTestApp({ db, clock });

let answer: (request: LlmRequest) => Promise<Partial<LlmResponse> | Error>;
const { client } = fakeLlm((request) => answer(request));
const untilAborted = async (request: LlmRequest) => {
  await new Promise((resolve) =>
    request.signal?.addEventListener("abort", resolve, { once: true }),
  );
  return new LlmCallError("aborted");
};

let boss: Boss;
beforeAll(async () => {
  boss = createBoss(inject("databaseUrl"));
  await boss.start();
  await registerLlmJobs(boss, llmDeps(db, client, { clock }));
});
afterAll(() => boss.stop({ graceful: false }));

let carlos: Awaited<ReturnType<typeof createSignedInUser>>;
beforeEach(async () => {
  await truncateAll();
  jobs.sent.length = 0;
  carlos = await createSignedInUser(db, auth);
});

async function settled<T>(read: () => Promise<T>, done: (value: T) => boolean) {
  const deadline = Date.now() + 20_000;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    value = await read();
  }
  return value;
}

const draftRow = async (id: string) =>
  (await db.select().from(llmDrafts).where(eq(llmDrafts.id, id)))[0];
const planRow = async (id: string) =>
  (await db.select().from(weeklyPlans).where(eq(weeklyPlans.id, id)))[0];

describe("LLM worker wiring", () => {
  it("AC-17: a lesson job at its file-wait cap stops waiting and runs", async () => {
    const lesson = await seedLesson(db, carlos.userId);
    await seedFile(db, carlos.userId, lesson.id, { kind: "docx", extractionStatus: "pending" });
    const draft = await queueDraft(db, carlos.userId, { type: "lesson", id: lesson.id });
    answer = async () => ({ output: enrichmentOutput() });
    await boss.send(QUEUES.lessonEnrich, { draftId: draft.id, waits: MAX_FILE_WAITS });
    const row = await settled(
      () => draftRow(draft.id),
      (value) => value?.status !== "queued",
    );
    expect(row?.status).toBe("pending");
  }, 30_000);

  it("a draft job that outlives its pg-boss limit aborts its Claude call and fails the draft", async () => {
    const topic = await seedTopic(db, carlos.userId);
    const draft = await queueDraft(db, carlos.userId, { type: "topic", id: topic.id });
    answer = untilAborted;
    await boss.send(QUEUES.topicImprove, { draftId: draft.id }, { expireInSeconds: 1 });
    const row = await settled(
      () => draftRow(draft.id),
      (value) => value?.status === "failed",
    );
    expect(row).toMatchObject({ status: "failed", error: "aborted" });
  }, 30_000);

  it("a weekly plan job that outlives its pg-boss limit aborts its Claude call and fails the plan", async () => {
    await Promise.all(
      ["Tríadas", "Escalas"].map((title) => seedTopic(db, carlos.userId, { title })),
    );
    const response = await app.request(`${TEST_APP_URL}/api/plans`, {
      method: "POST",
      headers: { cookie: carlos.cookie, "content-type": "application/json" },
      body: "{}",
    });
    const { plan } = await bodyOf(response);
    answer = untilAborted;
    await boss.send(QUEUES.weeklyPlan, jobs.sent.at(-1)?.data, { expireInSeconds: 1 });
    const row = await settled(
      () => planRow(plan.id),
      (value) => value?.llmStatus === "failed",
    );
    expect(row).toMatchObject({ llmStatus: "failed", llmError: "aborted" });
  }, 30_000);
});
