import { NestFactory } from '@nestjs/core';

import { BrandDeploymentError, commandBrand } from '../../platform/brand/deployment.js';
import type { CommandOutput } from '../storefront/website-admin.js';
import { FilesModule } from './files.module.js';
import { FilesService } from './files.service.js';

/**
 * `images-backfill`, `pnpm admin:images-backfill` (D-1052): give the deployment's brand's
 * website images (product, category and website pictures) stored before the `xl` size existed
 * their `xl` size, from each stored original, the way an upload makes it now. The sizes already
 * served are never touched, so a page open while it runs keeps every picture.
 *
 *   node dist/main.admin.js images-backfill
 *
 * Safe to run again and to stop half way: a file that has `xl` is not read twice. Progress
 * goes to stderr; stdout is one line, `checked=<n> added=<n> failed=<n>`. A file whose original
 * is gone is counted as failed and keeps serving `full` where the website asks for `xl`.
 * The brand is `ERP_BRAND_SLUG`, else the database's one brand.
 */

/** A refusal the operator can act on; printed as one sentence, never with a stack. */
export class ImagesAdminRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImagesAdminRefused';
  }
}

export async function imagesBackfillCommand(io: CommandOutput): Promise<void> {
  let brand: Awaited<ReturnType<typeof commandBrand>>;
  try {
    brand = await commandBrand(process.env.ERP_BRAND_SLUG);
  } catch (error) {
    if (error instanceof BrandDeploymentError) throw new ImagesAdminRefused(error.message);
    throw error;
  }

  const context = await NestFactory.createApplicationContext(FilesModule, {
    logger: false,
    abortOnError: false,
  });
  try {
    const files = context.get(FilesService);
    io.err(`Adding the xl size to ${brand.slug}'s website images.\n`);
    const totals = await files.addMissingXl(brand.id, {
      onProgress: (done) => {
        io.err(
          `  checked ${String(done.checked)}, added ${String(done.added)}, failed ${String(done.failed)}\n`,
        );
      },
    });
    io.out(
      `checked=${String(totals.checked)} added=${String(totals.added)} failed=${String(totals.failed)}\n`,
    );
  } finally {
    await context.close().catch(() => undefined);
  }
}
