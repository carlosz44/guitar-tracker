import { FILE_WAIT_SECONDS, runLessonEnrichment } from "../llm/lesson-enrichment";
import { finishDraft, type LlmJobDeps } from "../llm/run";
import { runTopicImprove } from "../llm/topic-improve";
import { runWeeklyPlan, type WeeklyPlanJob } from "../planner/weekly-plan-job";
import { type Boss, ensureQueue, type JobData, QUEUES } from "./boss";

async function guarded(deps: LlmJobDeps, draftId: string, run: () => Promise<void>) {
  try {
    await run();
  } catch (error) {
    deps.logger.error({ err: error, draftId }, "llm job failed");
    await finishDraft(deps.db, draftId, { status: "failed", error: "internal" });
  }
}

export async function registerLlmJobs(boss: Boss, baseDeps: LlmJobDeps) {
  const deps: LlmJobDeps = {
    ...baseDeps,
    requeue: async (draftId, waits) => {
      await boss.send(QUEUES.lessonEnrich, { draftId, waits }, { startAfter: FILE_WAIT_SECONDS });
    },
  };
  await ensureQueue(boss, QUEUES.lessonEnrich);
  await ensureQueue(boss, QUEUES.topicImprove);
  await boss.work<JobData[typeof QUEUES.lessonEnrich]>(
    QUEUES.lessonEnrich,
    { pollingIntervalSeconds: 2 },
    async ([job]) => {
      if (!job) return;
      const { draftId, waits } = job.data;
      await guarded(deps, draftId, () =>
        runLessonEnrichment({ ...deps, signal: job.signal }, draftId, waits),
      );
    },
  );
  await boss.work<JobData[typeof QUEUES.topicImprove]>(
    QUEUES.topicImprove,
    { pollingIntervalSeconds: 2 },
    async ([job]) => {
      if (!job) return;
      await guarded(deps, job.data.draftId, () =>
        runTopicImprove({ ...deps, signal: job.signal }, job.data.draftId),
      );
    },
  );
  await ensureQueue(boss, QUEUES.weeklyPlan);
  await boss.work<WeeklyPlanJob>(
    QUEUES.weeklyPlan,
    { pollingIntervalSeconds: 2 },
    async ([job]) => {
      if (!job) return;
      try {
        await runWeeklyPlan({ ...deps, signal: job.signal }, job.data);
      } catch (error) {
        deps.logger.error(
          { err: error, planId: job.data.planId },
          "weekly plan job left its plan locked",
        );
      }
    },
  );
}
