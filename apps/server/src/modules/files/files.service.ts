import { createHash, randomUUID } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { defineAbilityFor, effectiveScope } from '@elysium/contracts';
import {
  StorageError,
  assertWithinLimit,
  buildStorageKey,
  mimeRuleFor,
  sniffMatches,
  sniffMime,
  variantKey,
  type StorageDriver,
} from '@elysium/integrations';

import type { ActiveContext } from '../../platform/http/context.js';
import { isProcessableImage, processImage, ImageRejected } from './image.js';
import { PUBLIC_MEDIA_PURPOSES, PURPOSE_RULES, type FilePurpose } from './files.policy.js';
import type { UploadTicketInput } from './files.schemas.js';
import type { Tx } from '@elysium/db';
import { sql } from 'drizzle-orm';

import {
  addVariant,
  findById,
  insertPending,
  markStored,
  markStoredIn,
  publicImagesMissingVariant,
  publicMediaRows,
  publicMediaRowsIn,
  recordVariants,
  underFileLock,
  underKeyLock,
  type FileRow,
} from './files.repository.js';

/**
 * Uploads and downloads (architecture §22).
 *
 * The rule this service exists to hold is one sentence: **authorize before you
 * sign**. A signed URL is a bearer token — once it exists it works for whoever
 * holds it, for as long as it lasts, and no later check can take it back. So
 * the permission decision happens against the row, before the driver is asked
 * for a URL, and the one function that can produce a download URL is the one
 * that made that decision.
 *
 * The opposite arrangement — sign first, check on the way out — is the shape
 * most file APIs have, and it is wrong in a way that does not show up in
 * testing: the 403 is returned, the URL is already minted, and whether it
 * leaked depends on what the logging middleware happened to record.
 */

export interface SignedDownload {
  readonly url: string;
  readonly expiresAt: Date;
  readonly file: PublicFile;
}

/** What a file looks like to a caller. Deliberately not the row. */
export interface PublicFile {
  readonly id: string;
  readonly purpose: string;
  readonly visibility: 'private' | 'public';
  readonly status: 'pending' | 'stored';
  readonly mime: string;
  readonly sizeBytes: number | null;
  readonly sha256: string | null;
  readonly originalName: string | null;
  readonly variants: Record<string, unknown>;
  readonly createdAt: Date;
}

export interface UploadTicket {
  readonly fileId: string;
  readonly url: string;
  readonly method: 'PUT';
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: Date;
  readonly maxBytes: number;
}

function present(row: FileRow): PublicFile {
  return {
    id: row.id,
    purpose: row.purpose,
    visibility: row.visibility,
    status: row.status,
    mime: row.mime,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    originalName: row.originalName,
    variants: row.variants,
    createdAt: row.createdAt,
  };
}

/** Turn a storage refusal into the HTTP answer it deserves. */
function mapStorageError(error: unknown): never {
  if (error instanceof StorageError) {
    switch (error.failure) {
      case 'not-found':
        throw new NotFoundException(error.message);
      case 'mime-rejected':
      case 'too-large':
      case 'key-invalid':
        throw new BadRequestException(error.message);
      case 'expired':
      case 'signature-invalid':
        // 403 rather than 401: there is nothing to re-authenticate with. The
        // link itself is the credential, and it is spent.
        throw new ForbiddenException(error.message);
      case 'driver-unavailable':
        // Rethrown, so it surfaces as a 500 and is logged as one. It means the
        // object store answered badly, which is our problem rather than the
        // caller's — a 400 would send them looking at their own request for a
        // fault that is not in it.
        throw error;
    }
  }
  if (error instanceof ImageRejected) throw new BadRequestException(error.message);
  throw error;
}

/** The image sizes the public media path serves (§22's three, D-507, and `xl`, D-1052). */
export const PUBLIC_VARIANTS = ['thumb', 'card', 'full', 'xl'] as const;
export type PublicVariant = (typeof PUBLIC_VARIANTS)[number];

/** A public image as the website is told about it: its id and each size's dimensions. */
export interface PublicImage {
  readonly fileId: string;
  readonly sizes: Readonly<Partial<Record<PublicVariant, { width: number; height: number }>>>;
}

/** The bytes of one size of a public image. */
export interface PublicMedia {
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly sha256: string;
}

function variantOf(
  row: FileRow,
  name: PublicVariant,
): { key: string; width: number; height: number; mime: string; sha256: string } | null {
  const entry = row.variants[name];
  if (typeof entry !== 'object' || entry === null) return null;
  const { key, width, height, mime, sha256 } = entry as Record<string, unknown>;
  if (
    typeof key !== 'string' ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    typeof mime !== 'string' ||
    typeof sha256 !== 'string'
  ) {
    return null;
  }
  return { key, width, height, mime, sha256 };
}

function describePublic(rows: readonly FileRow[]): ReadonlyMap<string, PublicImage> {
  const found = new Map<string, PublicImage>();
  for (const row of rows) {
    const sizes: Partial<Record<PublicVariant, { width: number; height: number }>> = {};
    for (const name of PUBLIC_VARIANTS) {
      const variant = variantOf(row, name);
      if (variant !== null) sizes[name] = { width: variant.width, height: variant.height };
    }
    if (Object.keys(sizes).length > 0) found.set(row.id, { fileId: row.id, sizes });
  }
  return found;
}

/** A small, bounded, time-limited map of found variants (`publicVariant`). */
class VariantCache {
  private static readonly TTL_MS = 10 * 60_000;
  private static readonly MAX = 5_000;
  private readonly entries = new Map<
    string,
    { readonly value: { key: string; mime: string; sha256: string }; readonly expires: number }
  >();

  get(key: string, now: number): { key: string; mime: string; sha256: string } | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined || entry.expires <= now) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: { key: string; mime: string; sha256: string }, now: number): void {
    if (this.entries.size >= VariantCache.MAX) this.entries.clear();
    this.entries.set(key, { value, expires: now + VariantCache.TTL_MS });
  }
}

/** The org segment of a storage key, as `buildStorageKey` writes it. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class FilesService {
  constructor(
    private readonly driver: StorageDriver,
    private readonly ttlSeconds: number,
    private readonly uploadTtlSeconds: number,
  ) {}

  /**
   * Issue a presigned PUT and the row it will fill.
   *
   * The row first, then the URL, and both bounded before either: the MIME type
   * must be on the allow-list, the declared size must be under that type's
   * ceiling, and a purpose that may never be public cannot be made public. The
   * last one is the one worth stating — `visibility` arrives from the client,
   * and a client-supplied field that can make a payslip world-readable is not a
   * field, it is a typo waiting to happen.
   */
  async createUploadTicket(
    context: ActiveContext,
    input: UploadTicketInput,
  ): Promise<UploadTicket> {
    try {
      const rule = mimeRuleFor(input.contentType);
      assertWithinLimit(input.sizeBytes, rule);

      const purposeRule = PURPOSE_RULES[input.purpose];
      const needs = purposeRule.createRequires;
      if (needs !== undefined && !context.isSuperAdmin) {
        const ability = defineAbilityFor({
          roles: context.roles,
          isSuperAdmin: context.isSuperAdmin,
          userId: context.userId,
          branchIds: context.branchIds,
          branchIdsByRole: context.branchIdsByRole,
        });
        if (!ability.can(needs.action, needs.subject)) {
          throw new ForbiddenException(
            `You cannot upload ${input.purpose} files in this organization.`,
          );
        }
      }
      // M38b (D-613): a purpose that names its types takes only those, and a video goes only
      // to a purpose that names it — the 90 MiB ceiling is for packing videos, not receipts.
      if (
        purposeRule.allowedMimes !== undefined
          ? !purposeRule.allowedMimes.includes(rule.mime)
          : rule.isVideo === true || rule.isAudio === true
      ) {
        throw new BadRequestException(`A ${input.purpose} file cannot be ${rule.mime}.`);
      }
      if (input.visibility === 'public' && !purposeRule.mayBePublic) {
        throw new BadRequestException(`A ${input.purpose} file cannot be public.`);
      }
      if (input.visibility === 'public' && !rule.isImage) {
        // The public bucket is served by the CDN with no authorization at all.
        // Only imagery belongs there; a "public PDF" is almost always somebody
        // reaching for the easy path with a document that should be signed.
        throw new BadRequestException('Only images may be stored in the public bucket.');
      }

      const fileId = randomUUID();
      const storageKey = buildStorageKey({
        visibility: input.visibility,
        orgId: context.orgId,
        fileId,
        extension: rule.extension,
      });

      await insertPending(
        { orgId: context.orgId, userId: context.userId },
        {
          id: fileId,
          storageKey,
          driver: this.driver.kind,
          visibility: input.visibility,
          purpose: input.purpose,
          ownerUserId: context.userId,
          mime: rule.mime,
          originalName: input.originalName ?? null,
        },
      );

      const ticket = await this.driver.presignPut({
        key: storageKey,
        contentType: rule.mime,
        maxBytes: rule.maxBytes,
        expiresInSeconds: this.uploadTtlSeconds,
      });

      return {
        fileId,
        url: ticket.url,
        method: ticket.method,
        headers: ticket.headers,
        expiresAt: ticket.expiresAt,
        maxBytes: ticket.maxBytes,
      };
    } catch (error) {
      return mapStorageError(error);
    }
  }

  /**
   * Keep bytes the server itself produced as a private file of a purpose (M38c, D-672): a
   * packing video cut from an IP camera's buffer. The same checks an upload meets (the type on
   * the allow-list and under its ceiling, the purpose taking that type, the bytes sniffed as
   * that type), then the row first, the bytes next and the row stored last, each step on its
   * own: no transaction is held across the write (invariant 6). The caller attaches the file
   * in its own transaction; one it never attaches is swept like an abandoned upload (D-619).
   */
  async storeProduced(input: {
    readonly orgId: string;
    /**
     * Whose file it is: the person the recording is filed under, or null for bytes no person
     * made (M45: a voice message a customer sent, downloaded from Meta).
     */
    readonly ownerUserId: string | null;
    readonly purpose: FilePurpose;
    readonly mime: string;
    readonly originalName: string;
    readonly bytes: Uint8Array;
  }): Promise<{ readonly fileId: string; readonly sizeBytes: number; readonly sha256: string }> {
    const rule = mimeRuleFor(input.mime);
    assertWithinLimit(input.bytes.byteLength, rule);
    const purposeRule = PURPOSE_RULES[input.purpose];
    if (
      purposeRule.allowedMimes !== undefined
        ? !purposeRule.allowedMimes.includes(rule.mime)
        : rule.isVideo === true || rule.isAudio === true
    ) {
      throw new BadRequestException(`A ${input.purpose} file cannot be ${rule.mime}.`);
    }
    // M45 (D-780): an audio rule takes its container's video sniff (`sniffMatches`).
    if (!sniffMatches(rule.mime, sniffMime(input.bytes))) {
      throw new BadRequestException(`The produced bytes are not ${rule.mime}.`);
    }

    const fileId = randomUUID();
    const storageKey = buildStorageKey({
      visibility: 'private',
      orgId: input.orgId,
      fileId,
      extension: rule.extension,
    });
    const actor = { orgId: input.orgId, userId: input.ownerUserId ?? 'system:files' };
    await insertPending(actor, {
      id: fileId,
      storageKey,
      driver: this.driver.kind,
      visibility: 'private',
      purpose: input.purpose,
      ownerUserId: input.ownerUserId,
      mime: rule.mime,
      originalName: input.originalName,
    });
    await this.driver.put(storageKey, input.bytes, rule.mime);
    const sha256 = createHash('sha256').update(input.bytes).digest('hex');
    const stored = await markStored(actor, {
      id: fileId,
      sizeBytes: input.bytes.byteLength,
      sha256,
      mime: rule.mime,
    });
    if (!stored) throw new ConflictException('A produced file was not recorded as stored.');
    return { fileId, sizeBytes: input.bytes.byteLength, sha256 };
  }

  /**
   * Confirm the bytes landed, and record what they actually are.
   *
   * This is where the client's claims stop mattering. The object is read back
   * from storage, hashed, measured and sniffed, and it is the *sniffed* type
   * that goes on the row — so the `Content-Type` the download endpoint later
   * serves is one the server decided. Without this step an uploader could store
   * HTML under an `image/png` ticket and have it rendered as a page on our own
   * origin, which is stored XSS against every session cookie scoped to the
   * domain.
   *
   * The size ceiling is enforced here too, and it has to be: neither driver can
   * bind a maximum to a presigned PUT. An over-sized object is refused and the
   * row stays `pending`, so nothing can download it.
   */
  async finalizeUpload(
    context: ActiveContext,
    fileId: string,
    scope: SqlLike,
  ): Promise<PublicFile> {
    const row = await this.load(context, fileId, scope);
    if (row.status === 'stored') return present(row);

    try {
      const rule = mimeRuleFor(row.mime);
      const actor = { orgId: context.orgId, userId: context.userId };

      /*
       * Under the row's lock when the bytes are on this machine (the local driver, D-417):
       * its PUT takes the same lock, so nothing can land between the size check and the
       * read, or after the finalize. R2's PUT never passes through the API, so a lock could
       * not stop it, and holding a transaction across a network read would break
       * invariant 6; there the capped read is what bounds the cost.
       */
      const examined =
        this.driver.kind === 'local'
          ? await underFileLock(actor, fileId, async (status, tx) => {
              if (status !== 'pending') return null;
              const found = await this.examine(row, rule);
              await markStoredIn(tx, { id: fileId, ...found.stored });
              return found;
            })
          : await (async () => {
              const found = await this.examine(row, rule);
              // A finalize that lost the race to another leaves the winner's row and makes
              // no variants of bytes it read (the ledger audit's N1).
              const won = await markStored(actor, { id: fileId, ...found.stored });
              return won ? found : null;
            })();

      if (examined !== null && rule.isImage && isProcessableImage(examined.stored.mime)) {
        await this.makeVariants(context, row.storageKey, fileId, examined.bytes);
      }

      const refreshed = await this.load(context, fileId, scope);
      return present(refreshed);
    } catch (error) {
      return mapStorageError(error);
    }
  }

  /**
   * Read what arrived and decide what it is: size, type, hash.
   *
   * This is where the client's claims stop mattering. The object is read back from storage,
   * measured, sniffed and hashed, and it is the *sniffed* type that goes on the row, so the
   * `Content-Type` the download endpoint later serves is one the server decided.
   *
   * The size twice, both before a byte is kept (M30, B1; D-417). First from the store's own
   * metadata, which turns an obviously oversized object away without reading it; then the
   * read itself stops at the type's ceiling, because the object can be replaced between the
   * two. A presigned PUT does not bind the length, so an uploader could put gigabytes where
   * they declared a kilobyte, and a few finalizes in parallel used to run the API out of
   * memory. An oversized object is deleted, so it cannot be finalized again or sit in the
   * bucket.
   */
  private async examine(
    row: FileRow,
    rule: ReturnType<typeof mimeRuleFor>,
  ): Promise<{
    bytes: Uint8Array;
    stored: { sizeBytes: number; sha256: string; mime: string };
  }> {
    const tooLarge = async (): Promise<never> => {
      await this.driver.remove(row.storageKey);
      assertWithinLimit(rule.maxBytes + 1, rule);
      throw new BadRequestException('The uploaded file is too large.');
    };

    const head = await this.driver.head(row.storageKey);
    if (head !== null && head.sizeBytes > rule.maxBytes) await tooLarge();

    let bytes: Uint8Array;
    try {
      bytes = await this.driver.get(row.storageKey, { maxBytes: rule.maxBytes });
    } catch (error) {
      if (error instanceof StorageError && error.failure === 'too-large') return tooLarge();
      throw error;
    }
    assertWithinLimit(bytes.byteLength, rule);

    const sniffed = sniffMime(bytes);
    /*
     * A type we cannot sniff is accepted only for the formats that genuinely
     * have no magic number — CSV is plain text. For everything else a
     * mismatch or an unrecognised header is a refusal, because the whole
     * point of this check is the case where the bytes are not what was
     * declared.
     */
    if (sniffed === null && rule.mime !== 'text/csv') {
      throw new BadRequestException('The uploaded bytes are not a file of the declared type.');
    }
    if (sniffed !== null && !sniffMatches(rule.mime, sniffed)) {
      throw new BadRequestException(
        `The uploaded bytes are ${sniffed}, not the ${rule.mime} the ticket was issued for.`,
      );
    }

    return {
      bytes,
      stored: {
        sizeBytes: bytes.byteLength,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        // The rule's type: equal to the sniff, or (M45) the audio type its container sniffs as.
        mime: rule.mime,
      },
    };
  }

  /**
   * Re-encode into thumb/card/full and store them.
   *
   * Inline rather than through pg-boss, for now. The honest reason: this slice
   * does not own the job runner, and an image that is resized synchronously is
   * correct but slow, while one enqueued against a queue that is not wired yet
   * is neither. The work is already a pure function (`processImage`), so moving
   * it behind `enqueue(tx, …)` is a call-site change — logged as a follow-up.
   */
  private async makeVariants(
    context: ActiveContext,
    storageKey: string,
    fileId: string,
    bytes: Uint8Array,
  ): Promise<void> {
    const processed = await processImage(bytes, (variant) =>
      variantKey(storageKey, variant, 'webp'),
    );

    const recorded: Record<string, unknown> = {};
    for (const [name, variant] of Object.entries(processed.variants)) {
      await this.driver.put(variant.key, variant.bytes, variant.mime);
      recorded[name] = {
        key: variant.key,
        width: variant.width,
        height: variant.height,
        sizeBytes: variant.sizeBytes,
        mime: variant.mime,
        sha256: variant.sha256,
      };
    }

    await recordVariants({ orgId: context.orgId, userId: context.userId }, fileId, recorded);
  }

  /**
   * Authorize, then sign. In that order, and the order is the whole design.
   *
   * Three gates, narrowing:
   *
   * 1. Row-level security plus the caller's own scope — a reseller sees only
   *    rows they own, and another brand's uuid does not resolve at all.
   * 2. The purpose gate: a private file the caller did not upload needs the
   *    ability that governs what kind of document it is. A payslip needs
   *    `read Payroll`, so a sales agent holding `read FileObject` still gets
   *    403 (§6, D-115).
   * 3. Only then is the driver asked for a URL, with the configured lifetime.
   *
   * Public objects skip gate 2 by definition: the CDN serves them to anybody.
   */
  async signDownload(
    context: ActiveContext,
    fileId: string,
    scope: SqlLike,
    options: {
      readonly rowCheckedByOwner?: boolean;
      /** The purpose the owning module expects (M38b): any other is "not found". */
      readonly purpose?: FilePurpose;
    } = {},
  ): Promise<SignedDownload> {
    const row = await this.load(context, fileId, scope);

    if (options.purpose !== undefined && row.purpose !== options.purpose) {
      throw new NotFoundException('Not found.');
    }

    if (row.status !== 'stored') {
      // A pending row is a ticket somebody never used. It is not a file yet,
      // and saying "not found" is the truthful answer as well as the safe one.
      throw new NotFoundException('Not found.');
    }

    this.assertMayRead(context, row, options.rowCheckedByOwner === true);

    try {
      const signed = await this.driver.presignGet({
        key: row.storageKey,
        expiresInSeconds: this.ttlSeconds,
        downloadFilename: row.originalName ?? undefined,
      });
      return { url: signed.url, expiresAt: signed.expiresAt, file: present(row) };
    } catch (error) {
      return mapStorageError(error);
    }
  }

  /** The row, or a 404 that does not say whether it exists in another org. */
  private async load(context: ActiveContext, fileId: string, scope: SqlLike): Promise<FileRow> {
    const row = await findById(
      { orgId: context.orgId, userId: context.userId },
      fileId,
      scope as never,
    );
    if (row === null) throw new NotFoundException('Not found.');
    return row;
  }

  /**
   * Gate 2: may this caller read *this kind of document*?
   *
   * The uploader always may — refusing somebody their own upload would be
   * absurd, and it is also what makes a reseller's KYC scan work without
   * granting them anything org-wide. Everyone else needs the purpose's ability.
   *
   * A purpose with no rule is refused. That direction matters: the opposite
   * default means a document type added by a later milestone is readable by
   * everyone until somebody notices.
   *
   * **Across the brand, unless the owning module has checked the row** (M30's B2,
   * D-413). A narrower grant of the purpose's subject is a grant over *some* rows: a
   * branch manager's `read Wallet` is their own branch's tills, everyone's `read
   * Employee` is their own record, an investor's `read Investor` is their own position.
   * Asked without a row, CASL answers yes to all of them, so a branch manager holding
   * another branch's receipt id, or any staff member holding a colleague's KYC scan id,
   * was handed a URL. The file row cannot say which branch, employee or investor a
   * document belongs to; the module that attached it can. So on this generic route a
   * narrower holder reads only what they uploaded, and the owning module's own download
   * route (the investors module's, today) checks the row and then passes
   * `rowCheckedByOwner`, which keeps the purpose gate and drops the reach.
   */
  private assertMayRead(context: ActiveContext, row: FileRow, rowCheckedByOwner: boolean): void {
    if (row.visibility === 'public') return;
    if (row.ownerUserId !== null && row.ownerUserId === context.userId) return;

    const rule = PURPOSE_RULES[row.purpose as FilePurpose] as
      (typeof PURPOSE_RULES)[FilePurpose] | undefined;
    if (rule === undefined) {
      throw new ForbiddenException('This file has no download policy, so nobody may read it.');
    }

    const ability = defineAbilityFor({
      roles: context.roles,
      isSuperAdmin: context.isSuperAdmin,
      userId: context.userId,
      branchIds: context.branchIds,
      branchIdsByRole: context.branchIdsByRole,
    });

    const reach = context.isSuperAdmin
      ? 'org'
      : effectiveScope(context.roles, rule.readRequires.action, rule.readRequires.subject);
    const allowed = rowCheckedByOwner
      ? ability.can(rule.readRequires.action, rule.readRequires.subject)
      : reach === 'org';
    if (!allowed) {
      // Says what the document is, not what the caller lacks. Listing the
      // missing ability back at them turns a denial into a way of mapping the
      // matrix from outside.
      throw new ForbiddenException(`You cannot read ${row.purpose} files in this organization.`);
    }
  }

  /**
   * The bytes of a stored, private file of a purpose, for a module that has checked the row it
   * belongs to and serves or sends them itself (M45, D-780): the inbox plays a voice message to
   * staff through its own route, and its send job hands a recording to ffmpeg. Null when there is
   * no such file in this brand, so a caller never learns about another purpose's file. Reads
   * storage, so it runs with no transaction open (invariant 6).
   */
  async storedBytes(
    orgId: string,
    fileId: string,
    purpose: FilePurpose,
  ): Promise<{ readonly bytes: Uint8Array; readonly mime: string } | null> {
    const row = await findById({ orgId, userId: 'system:files' }, fileId, sql`true`);
    if (row?.purpose !== purpose || row.status !== 'stored' || row.visibility !== 'private') {
      return null;
    }
    try {
      const rule = mimeRuleFor(row.mime);
      const bytes = await this.driver.get(row.storageKey, { maxBytes: rule.maxBytes });
      return { bytes, mime: row.mime };
    } catch (error) {
      if (error instanceof StorageError && error.failure === 'not-found') return null;
      return mapStorageError(error);
    }
  }

  // --- the public media path (M33, D-507) -----------------------------------------------------

  /**
   * The public images among these ids, with each size's dimensions, for the storefront API
   * to describe — inside the caller's transaction, never a second connection inside one (the
   * M33 ledger audit's H1). A file that is private, pending, of another purpose or of another
   * brand is simply absent: the website is never told it exists.
   */
  async publicImagesIn(
    tx: Tx,
    orgId: string,
    fileIds: readonly string[],
    purposes: readonly FilePurpose[] = PUBLIC_MEDIA_PURPOSES,
  ): Promise<ReadonlyMap<string, PublicImage>> {
    const ids = [...new Set(fileIds)].filter((id) => UUID.test(id));
    const allowed = purposes.filter((purpose) => PUBLIC_MEDIA_PURPOSES.includes(purpose));
    return describePublic(await publicMediaRowsIn(tx, orgId, ids, allowed));
  }

  /**
   * One size of one public image, for `GET /media/:orgId/:fileId/:variant`.
   *
   * Only the re-encoded variants are ever served, never the original upload: the original
   * still carries whatever the camera wrote into it (§22 strips EXIF in the variants), and
   * the website has no use for it. Null for anything that is not a stored public image of a
   * website purpose in that brand, so the route answers one 404 for every reason.
   *
   * What a found variant is (its key, type and hash) is kept for ten minutes in the
   * process: a variant never changes once written, so a repeated image costs no database
   * round trip (M33's ledger audit, L5). A miss is never kept, so an upload finished a
   * moment ago is served at once.
   */
  async publicVariant(
    orgId: string,
    fileId: string,
    name: PublicVariant,
  ): Promise<PublicMedia | null> {
    if (!UUID.test(orgId) || !UUID.test(fileId)) return null;
    const cacheKey = `${orgId}/${fileId}/${name}`;
    let variant = this.variantCache.get(cacheKey, Date.now());
    if (variant === undefined) {
      const [row] = await publicMediaRows(orgId, [fileId], PUBLIC_MEDIA_PURPOSES);
      const found = row === undefined ? null : variantOf(row, name);
      if (found === null) return null;
      variant = { key: found.key, mime: found.mime, sha256: found.sha256 };
      this.variantCache.set(cacheKey, variant, Date.now());
    }
    try {
      const bytes = await this.driver.get(variant.key);
      return { bytes, mime: variant.mime, sha256: variant.sha256 };
    } catch (error) {
      if (error instanceof StorageError && error.failure === 'not-found') return null;
      throw error;
    }
  }

  private readonly variantCache = new VariantCache();

  /**
   * D-1052's backfill: give the brand's public website images that were stored before `xl`
   * existed their `xl` size, made from the stored original exactly as an upload makes it.
   * The sizes already served are not touched. Idempotent and resumable: a file that already
   * has `xl` is not read again, and one whose original is gone is counted and skipped.
   * No transaction is held while the bytes are read, encoded or written (invariant 6).
   */
  async addMissingXl(
    orgId: string,
    options: {
      readonly batch?: number;
      readonly onProgress?: (done: { checked: number; added: number; failed: number }) => void;
    } = {},
  ): Promise<{ checked: number; added: number; failed: number }> {
    const batch = options.batch ?? 50;
    const totals = { checked: 0, added: 0, failed: 0 };
    let afterId: string | null = null;
    for (;;) {
      const rows = await publicImagesMissingVariant(
        orgId,
        'xl',
        PUBLIC_MEDIA_PURPOSES,
        batch,
        afterId,
      );
      if (rows.length === 0) break;
      for (const row of rows) {
        totals.checked += 1;
        try {
          if (!isProcessableImage(row.mime)) throw new Error('not an image');
          const original = await this.driver.get(row.storageKey);
          const processed = await processImage(
            original,
            (variant) => variantKey(row.storageKey, variant, 'webp'),
            ['xl'],
          );
          const xl = processed.variants.xl;
          if (xl === undefined) throw new Error('no xl made');
          await this.driver.put(xl.key, xl.bytes, xl.mime);
          const added = await addVariant(orgId, row.id, 'xl', {
            key: xl.key,
            width: xl.width,
            height: xl.height,
            sizeBytes: xl.sizeBytes,
            mime: xl.mime,
            sha256: xl.sha256,
          });
          if (added) totals.added += 1;
        } catch {
          // The original is gone or unreadable: the file keeps its three sizes and the
          // website's `xl` link falls back to `full` (storefront-public.service.ts).
          totals.failed += 1;
        }
      }
      afterId = rows[rows.length - 1]?.id ?? null;
      options.onProgress?.({ ...totals });
    }
    return totals;
  }

  /**
   * Remove stored bytes whose row is already gone (M38b, D-612): the `files.remove_object` job,
   * run after the transaction that deleted the row committed, never inside one (invariant 6's
   * rule for anything that leaves the database). Only keys under this brand's own prefix are
   * touched, and a key already gone is success, so a retried job is harmless.
   */
  async removeStored(orgId: string, keys: readonly string[]): Promise<number> {
    let removed = 0;
    for (const key of keys) {
      const segments = key.split('/');
      if (segments.length < 3 || segments[1] !== orgId) {
        throw new Error('A stored object outside this brand cannot be removed for it.');
      }
      if (segments[0] !== 'private' && segments[0] !== 'public') {
        throw new Error('Not a stored object key.');
      }
      await this.driver.remove(key);
      removed += 1;
    }
    return removed;
  }

  /**
   * Refuse a signed PUT before its body is read (M38b audit, W3).
   *
   * `PUT /v1/files/content` is public, and a packing video's type may be 90 MiB: checking
   * the token only in the handler meant a stranger with a junk token could make this process
   * buffer 90 MiB first. An `onRequest` hook (`FileUploadGate`) calls this with the headers
   * alone: the token's signature, expiry and method, the declared content type against the
   * signed one, and the declared `Content-Length` against that type's ceiling. A body without
   * a length is still bounded by the parser's `bodyLimit` for the signed type, which the
   * content-type check has just made the right one. The handler checks all of it again with
   * the bytes in hand. Throws the same refusals the handler would.
   */
  assertUploadRequest(token: string, contentType: string, contentLength: number | undefined): void {
    try {
      const { rule } = this.uploadClaims(token, contentType);
      if (contentLength !== undefined) assertWithinLimit(contentLength, rule);
    } catch (error) {
      mapStorageError(error);
    }
  }

  /** What a signed PUT token allows, checked against the request's declared type. */
  private uploadClaims(
    token: string,
    contentType: string,
  ): { readonly claims: { readonly key: string }; readonly rule: ReturnType<typeof mimeRuleFor> } {
    const local = this.driver as StorageDriver & {
      verify?: (token: string) => { key: string; method: string; contentType?: string };
    };
    if (typeof local.verify !== 'function') throw new NotFoundException('Not found.');

    const claims = local.verify(token);
    if (claims.method !== 'PUT') throw new ForbiddenException('This link is not an upload.');

    const declared = (contentType.split(';')[0] ?? '').trim().toLowerCase();
    if (claims.contentType !== undefined && claims.contentType !== declared) {
      throw new BadRequestException(
        `This ticket was issued for ${claims.contentType}, not ${declared}.`,
      );
    }
    return { claims, rule: mimeRuleFor(claims.contentType ?? declared) };
  }

  /**
   * Accept the bytes a local signed PUT ticket points at.
   *
   * The local driver's equivalent of uploading straight to R2, and it exists so
   * the two paths are the same shape: the client PUTs to a URL it was given,
   * nothing about the request is trusted except the token, and the server is
   * not a proxy in either case. Without it the local driver would need a
   * different client flow from production, and the flow tests exercise would be
   * the one nobody deploys.
   *
   * Three things are checked, and each is a real refusal rather than a
   * formality: the token's signature and expiry, the content type against the
   * one that was signed, and the size against that type's ceiling. The last is
   * the ceiling neither driver can put on the URL itself, so this is where it
   * has to be.
   */
  async writeSignedContent(token: string, bytes: Uint8Array, contentType: string): Promise<void> {
    try {
      const { claims, rule } = this.uploadClaims(token, contentType);
      assertWithinLimit(bytes.byteLength, rule);

      // Only a pending upload takes bytes. A ticket lives for minutes after the finalize,
      // and a PUT in that window used to replace a stored document's bytes, unaudited,
      // after its hash and sniffed type were recorded (D-389). Written under the row's
      // lock, which the finalize holds while it examines the bytes (D-417), so a PUT
      // cannot land between its size check and its read either.
      const orgId = claims.key.split('/')[1] ?? '';
      const refused = () =>
        new ConflictException('This upload is already stored, or was never started.');
      if (!UUID.test(orgId)) throw refused();
      await underKeyLock(orgId, claims.key, async (status) => {
        if (status !== 'pending') throw refused();
        await this.driver.put(claims.key, bytes, rule.mime);
      });
    } catch (error) {
      mapStorageError(error);
    }
  }

  /**
   * Serve the bytes a local signed URL points at.
   *
   * Only the local driver has this: R2 serves its own signed URLs and the
   * request never reaches us. The token is the entire authorization here — it
   * was issued by `signDownload` after the three gates above — so this method
   * does nothing but verify it and read the key it names.
   */
  async readSignedContent(
    token: string,
  ): Promise<{ bytes: Uint8Array; contentType: string; filename?: string }> {
    const local = this.driver as StorageDriver & {
      verify?: (token: string) => { key: string; method: string; downloadFilename?: string };
    };
    if (typeof local.verify !== 'function') {
      throw new NotFoundException('Not found.');
    }

    try {
      const claims = local.verify(token);
      if (claims.method !== 'GET') throw new ForbiddenException('This link is not a download.');
      const [bytes, head] = await Promise.all([
        this.driver.get(claims.key),
        this.driver.head(claims.key),
      ]);
      return {
        bytes,
        contentType: head?.contentType ?? 'application/octet-stream',
        ...(claims.downloadFilename === undefined ? {} : { filename: claims.downloadFilename }),
      };
    } catch (error) {
      return mapStorageError(error);
    }
  }
}

/**
 * The SQL fragment `scopeWhere` produces.
 *
 * Typed loosely here so the service does not import Drizzle: it never inspects
 * the value, it only hands it to the repository. Narrowing it would mean this
 * module depended on the ORM for a value it treats as opaque.
 */
export type SqlLike = object;
