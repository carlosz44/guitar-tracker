import { and, eq, lt, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { PgBoss, type Queue } from "pg-boss";

export const QUEUES = {
  heartbeat: "system.heartbeat",
  backup: "system.backup",
  fileExtract: "file.extract",
  fileCleanup: "file.cleanup-stale",
  sessionClose: "session.close-stale",
  lessonEnrich: "llm.lesson-enrich",
  topicImprove: "llm.topic-improve",
  weeklyPlan: "llm.weekly-plan",
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

export const QUEUE_OPTIONS: Record<QueueName, Omit<Queue, "name"> & { expireInSeconds: number }> = {
  [QUEUES.heartbeat]: { retryLimit: 0, expireInSeconds: 60, deleteAfterSeconds: 60 * 60 },
  [QUEUES.backup]: { retryLimit: 3, retryBackoff: true, retryDelay: 60, expireInSeconds: 30 * 60 },
  [QUEUES.fileExtract]: {
    retryLimit: 2,
    retryBackoff: true,
    retryDelay: 10,
    expireInSeconds: 5 * 60,
  },
  [QUEUES.fileCleanup]: {
    retryLimit: 0,
    expireInSeconds: 10 * 60,
    deleteAfterSeconds: 24 * 60 * 60,
  },
  [QUEUES.sessionClose]: {
    retryLimit: 0,
    expireInSeconds: 5 * 60,
    deleteAfterSeconds: 24 * 60 * 60,
  },
  [QUEUES.lessonEnrich]: { retryLimit: 0, expireInSeconds: 10 * 60 },
  [QUEUES.topicImprove]: { retryLimit: 0, expireInSeconds: 5 * 60 },
  [QUEUES.weeklyPlan]: { retryLimit: 0, expireInSeconds: 5 * 60 },
};

const olderThan = (column: AnyPgColumn, seconds: number) =>
  lt(column, sql`now() - make_interval(secs => ${seconds})`);

// pg-boss times a job only once it runs, so a queued row gets a flat 15 minutes before it is lost.
export function lostJob(queue: QueueName, status: AnyPgColumn, updatedAt: AnyPgColumn) {
  return or(
    and(eq(status, "running"), olderThan(updatedAt, QUEUE_OPTIONS[queue].expireInSeconds + 60)),
    and(eq(status, "queued"), olderThan(updatedAt, 15 * 60)),
  );
}

export function createBoss(connectionString: string, role: "worker" | "api" = "worker") {
  return new PgBoss({
    connectionString,
    schema: "pgboss",
    application_name: `guitar-tracker-${role}`,
    ...(role === "api" ? { max: 2, supervise: false, schedule: false } : { max: 3 }),
  });
}

export async function ensureQueue(boss: PgBoss, name: QueueName) {
  await boss.createQueue(name, QUEUE_OPTIONS[name]);
}

export type Boss = PgBoss;

export interface JobData {
  [QUEUES.fileExtract]: { fileId: string };
  [QUEUES.lessonEnrich]: { draftId: string; waits?: number };
  [QUEUES.topicImprove]: { draftId: string };
  [QUEUES.weeklyPlan]: { planId: string; dates: string[]; jobId: string };
}

export interface JobQueue {
  send<N extends keyof JobData>(name: N, data: JobData[N]): Promise<void>;
}

export function bossQueue(boss: PgBoss): JobQueue {
  return {
    async send(name, data) {
      await boss.send(name, data);
    },
  };
}
