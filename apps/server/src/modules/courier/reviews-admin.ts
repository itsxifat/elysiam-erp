import { NestFactory } from '@nestjs/core';
import { currentDatabaseConfig } from '@elysium/db';
import { pino } from 'pino';

import { ALL_QUEUES } from '../../job-queues.js';
import { BrandDeploymentError, commandBrand } from '../../platform/brand/deployment.js';
import { activeJobsRuntime, JobsRuntime } from '../../platform/jobs/jobs.runtime.js';
import { CourierModule } from './courier.module.js';
import { OutcomeReviewsService } from './reviews.service.js';

/**
 * `main.admin.ts`'s `reviews-backfill` (M58, D-1045): the backfill Settings → Workflow's "Open
 * reviews for parcels already reported" runs, from the server, for the deployment's brand
 * (`ERP_BRAND_SLUG`, else the database's one brand). It opens a review for every parcel a courier
 * reported partly delivered, cancelled or coming back whose order has none; run again it opens
 * nothing. It is how check 8 runs on a copy of a brand's data, where nobody signs in.
 *
 * The courier module is booted in an application context of its own, no HTTP, against
 * `DATABASE_URL` as `erp_app` inside the brand's row-level security. Offers are queued for the
 * worker, so a job client is started for the run (send only, as the camera process's). Stdout is
 * one line, `opened=<n> skipped=<n>`; everything for the operator goes to stderr.
 */

export interface ReviewsCommandOutput {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

/** A refusal the operator can act on; printed as one sentence, never with a stack. */
export class ReviewsAdminRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReviewsAdminRefused';
  }
}

export async function reviewsBackfillCommand(io: ReviewsCommandOutput): Promise<void> {
  await runReviewsBackfill(await brandOf(), io);
}

/** The backfill for one brand, the courier module booted for it. Exported for its test. */
export async function runReviewsBackfill(
  brand: { readonly id: string; readonly slug: string },
  io: ReviewsCommandOutput,
): Promise<{ readonly opened: number; readonly skipped: number }> {
  // A process that already runs jobs (a test's worker) keeps its own runtime.
  const jobs =
    activeJobsRuntime() === undefined
      ? await JobsRuntime.start({
          role: 'client',
          connectionString: currentDatabaseConfig().DATABASE_URL,
          queues: ALL_QUEUES,
          logger: pino({ level: 'warn' }, process.stderr),
        })
      : null;
  try {
    const context = await NestFactory.createApplicationContext(CourierModule, {
      logger: false,
      abortOnError: false,
    });
    try {
      const { opened, skipped } = await context.get(OutcomeReviewsService).backfill(brand.id);
      io.err(
        `Outcome reviews for ${brand.slug}: ${String(opened)} opened, ${String(skipped)} skipped (their order has moved on).\n`,
      );
      io.out(`opened=${String(opened)} skipped=${String(skipped)}\n`);
      return { opened, skipped };
    } finally {
      await context.close().catch(() => undefined);
    }
  } finally {
    await jobs?.stop();
  }
}

async function brandOf() {
  try {
    return await commandBrand(process.env.ERP_BRAND_SLUG);
  } catch (error) {
    if (error instanceof BrandDeploymentError) throw new ReviewsAdminRefused(error.message);
    throw error;
  }
}
