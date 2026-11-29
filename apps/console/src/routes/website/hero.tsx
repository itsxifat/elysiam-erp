import { Button, Checkbox, ConfirmDialog, Dialog, StatusBadge } from '@elysium/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { GripVertical, Pencil, Plus, Trash2 } from 'lucide-react';
import { useEffect, useId, useState } from 'react';

import { useAbility } from '../../auth/session.js';
import {
  createSlide,
  deleteSlide,
  listSlides,
  reorderSlides,
  previewUrl,
  updateSlide,
  type HeroSlide,
} from './api.js';
import { useWebsiteT } from './messages.js';
import {
  control,
  Empty,
  Field,
  ImagePicker,
  Loadable,
  MoveButtons,
  moved,
  Preview,
  Problem,
  useDragReorder,
  WebsitePage,
} from './parts.js';
import '../../i18n/website.js';

/**
 * Website → Hero slides (M33, D-504): the home page's slides in the order they play, each
 * with a desktop image, an optional tablet one and an optional mobile one (D-1052), where it
 * leads and whether it shows. Drag a row, or use its arrows, to reorder; the new order is saved
 * at once.
 */

/**
 * The website's slide sizes (D-1052), the same for one slide or five: with two or more the
 * website shows a slider, every slide at these shapes.
 */
const SLIDE_SIZES = {
  desktop: { width: 2400, height: 1000 },
  tablet: { width: 2048, height: 1024 },
  mobile: { width: 1080, height: 1350 },
} as const;
type SlideSize = (typeof SLIDE_SIZES)[keyof typeof SLIDE_SIZES];
export function WebsiteHeroPage() {
  const t = useWebsiteT();
  const ability = useAbility();
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ['website', 'hero'], queryFn: listSlides });
  const [editing, setEditing] = useState<HeroSlide | 'new' | null>(null);
  const [deleting, setDeleting] = useState<HeroSlide | null>(null);
  const mayCreate = ability.can('create', 'Storefront');
  const mayUpdate = ability.can('update', 'Storefront');
  const mayDelete = ability.can('delete', 'Storefront');

  const reorder = useMutation({
    mutationFn: (ids: readonly string[]) => reorderSlides(ids),
    onSuccess: (next) => queryClient.setQueryData(['website', 'hero'], next),
  });
  const items = query.data?.items ?? [];
  // The website uses a tablet or mobile image only when every shown slide has one (D-1052),
  // so a mix is said here rather than discovered on a phone.
  const shown = items.filter((slide) => slide.isActive);
  const partly = (has: (slide: HeroSlide) => boolean) => shown.some(has) && !shown.every(has);
  const tabletUnused = partly((slide) => slide.tabletFileId !== null);
  const mobileUnused = partly((slide) => slide.mobileFileId !== null);
  const move = (from: number, to: number) =>
    reorder.mutate(moved(items, from, to).map((slide) => slide.id));
  const drag = useDragReorder(move);

  return (
    <WebsitePage tab="/website/hero">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-2xl space-y-1 text-sm text-muted-foreground">
          <p>{t('web.hero.caption')}</p>
          <p>{t('web.hero.sizes')}</p>
        </div>
        {mayCreate ? (
          <Button size="sm" onClick={() => setEditing('new')}>
            <Plus aria-hidden />
            {t('web.hero.add')}
          </Button>
        ) : null}
      </div>
      {tabletUnused || mobileUnused ? (
        <div className="space-y-1 rounded-lg border border-border bg-muted px-3 py-2 text-sm">
          {tabletUnused ? <p>{t('web.hero.tabletUnused')}</p> : null}
          {mobileUnused ? <p>{t('web.hero.mobileUnused')}</p> : null}
        </div>
      ) : null}
      <Loadable query={query}>
        {(data) =>
          data.items.length === 0 ? (
            <Empty />
          ) : (
            <ol className="divide-y divide-border rounded-lg border border-border bg-card">
              {data.items.map((slide, index) => (
                <li
                  key={slide.id}
                  {...(mayUpdate ? drag(index) : {})}
                  className="flex items-center gap-3 px-3 py-2 data-[dragging=true]:opacity-50"
                >
                  {mayUpdate ? (
                    <GripVertical
                      aria-hidden
                      className="size-4 shrink-0 cursor-grab text-muted-foreground"
                    />
                  ) : null}
                  <Preview fileId={slide.desktopFileId} alt={slide.altText ?? ''} />
                  <div className="min-w-0 flex-1 text-sm">
                    <p className="truncate font-medium">{slide.altText ?? slide.link}</p>
                    <p className="truncate text-xs text-muted-foreground">{slide.link}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {[
                        t('web.hero.short.desktop'),
                        slide.tabletFileId === null ? null : t('web.hero.short.tablet'),
                        slide.mobileFileId === null ? null : t('web.hero.short.mobile'),
                      ]
                        .filter((part) => part !== null)
                        .join(' · ')}
                    </p>
                  </div>
                  <StatusBadge tone={slide.isActive ? 'success' : 'neutral'}>
                    {slide.isActive ? t('web.on') : t('web.off')}
                  </StatusBadge>
                  {mayUpdate ? (
                    <MoveButtons
                      index={index}
                      count={data.items.length}
                      disabled={reorder.isPending}
                      onMove={move}
                      label={slide.altText ?? slide.link}
                    />
                  ) : null}
                  {mayUpdate ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`${t('web.edit')}: ${slide.altText ?? slide.link}`}
                      onClick={() => setEditing(slide)}
                    >
                      <Pencil aria-hidden />
                    </Button>
                  ) : null}
                  {mayDelete ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`${t('web.delete')}: ${slide.altText ?? slide.link}`}
                      onClick={() => setDeleting(slide)}
                    >
                      <Trash2 aria-hidden />
                    </Button>
                  ) : null}
                </li>
              ))}
            </ol>
          )
        }
      </Loadable>
      <Problem error={reorder.error} />
      {editing === null ? null : (
        <SlideDialog
          key={editing === 'new' ? 'new' : editing.id}
          slide={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
        />
      )}
      {deleting === null ? null : (
        <ConfirmDialog
          open
          onOpenChange={(next) => {
            if (!next) setDeleting(null);
          }}
          title={t('web.deleteTitle')}
          description={t('web.deleteDetail')}
          confirmLabel={t('web.delete')}
          cancelLabel={t('web.cancel')}
          closeLabel={t('web.close')}
          destructive
          onConfirm={async () => {
            await deleteSlide(deleting.id);
            setDeleting(null);
            await queryClient.invalidateQueries({ queryKey: ['website', 'hero'] });
          }}
        />
      )}
    </WebsitePage>
  );
}

function SlideDialog({
  slide,
  onClose,
}: {
  readonly slide: HeroSlide | null;
  readonly onClose: () => void;
}) {
  const t = useWebsiteT();
  const id = useId();
  const queryClient = useQueryClient();
  const [desktop, setDesktop] = useState<string | null>(slide?.desktopFileId ?? null);
  const [tablet, setTablet] = useState<string | null>(slide?.tabletFileId ?? null);
  const [mobile, setMobile] = useState<string | null>(slide?.mobileFileId ?? null);
  const [link, setLink] = useState(slide?.link ?? '/');
  const [alt, setAlt] = useState(slide?.altText ?? '');
  const [active, setActive] = useState(slide?.isActive ?? true);

  const save = useMutation({
    mutationFn: () => {
      if (desktop === null) throw new Error(t('web.hero.noImage'));
      const input = {
        desktopFileId: desktop,
        tabletFileId: tablet,
        mobileFileId: mobile,
        link: link.trim(),
        altText: alt.trim() === '' ? null : alt.trim(),
        isActive: active,
      };
      return slide === null ? createSlide(input) : updateSlide(slide.id, input);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['website', 'hero'] });
      onClose();
    },
  });

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t('web.hero.formTitle')}
      closeLabel={t('web.close')}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {t('web.cancel')}
          </Button>
          <Button disabled={desktop === null || save.isPending} onClick={() => save.mutate()}>
            {t('web.save')}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ImageSlot
          label={t('web.hero.desktop')}
          sizeLabel={t('web.hero.desktopSize')}
          size={SLIDE_SIZES.desktop}
          fileId={desktop}
          alt={alt}
          previewClassName="h-14 w-36"
          onUploaded={setDesktop}
        />
        <ImageSlot
          label={t('web.hero.tablet')}
          sizeLabel={t('web.hero.tabletSize')}
          size={SLIDE_SIZES.tablet}
          fileId={tablet}
          alt={alt}
          previewClassName="h-14 w-28"
          onUploaded={setTablet}
          onRemove={() => setTablet(null)}
        />
        <ImageSlot
          label={t('web.hero.mobile')}
          sizeLabel={t('web.hero.mobileSize')}
          size={SLIDE_SIZES.mobile}
          fileId={mobile}
          alt={alt}
          previewClassName="h-20 w-16"
          onUploaded={setMobile}
          onRemove={() => setMobile(null)}
        />
        <Field id={`${id}-link`} label={t('web.hero.link')} hint={t('web.settings.linkHelp')}>
          <input
            id={`${id}-link`}
            value={link}
            maxLength={500}
            className={control}
            onChange={(event) => setLink(event.target.value)}
          />
        </Field>
        <Field id={`${id}-alt`} label={t('web.hero.alt')}>
          <input
            id={`${id}-alt`}
            value={alt}
            maxLength={200}
            className={control}
            onChange={(event) => setAlt(event.target.value)}
          />
        </Field>
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={active} onCheckedChange={(next) => setActive(next === true)} />
          {t('web.hero.show')}
        </label>
        <Problem error={save.error} />
      </div>
    </Dialog>
  );
}

/** One of a slide's three images: its exact size, the upload, and a check of what was uploaded. */
function ImageSlot({
  label,
  sizeLabel,
  size,
  fileId,
  alt,
  previewClassName,
  onUploaded,
  onRemove,
}: {
  readonly label: string;
  readonly sizeLabel: string;
  readonly size: SlideSize;
  readonly fileId: string | null;
  readonly alt: string;
  readonly previewClassName: string;
  readonly onUploaded: (fileId: string) => void;
  readonly onRemove?: () => void;
}) {
  const t = useWebsiteT();
  return (
    <div className="space-y-1.5 text-sm">
      <p className="font-medium">{label}</p>
      <p className="text-xs text-muted-foreground">{sizeLabel}</p>
      <div className="flex flex-wrap items-center gap-3">
        {fileId === null ? null : (
          <Preview fileId={fileId} alt={alt} className={previewClassName} />
        )}
        <ImagePicker purpose="storefront-image" onUploaded={onUploaded} />
        {fileId === null || onRemove === undefined ? null : (
          <Button size="sm" variant="ghost" onClick={onRemove}>
            {t('web.settings.remove')}
          </Button>
        )}
      </div>
      {fileId === null ? null : <SizeCheck fileId={fileId} size={size} />}
    </div>
  );
}

/**
 * What the uploaded image measures against its slot (D-1052): another shape is cropped by the
 * website, and a smaller one looks soft. Read from the image itself; says nothing until it loads
 * and nothing when it fits.
 */
function SizeCheck({ fileId, size }: { readonly fileId: string; readonly size: SlideSize }) {
  const t = useWebsiteT();
  const url = useQuery({
    queryKey: ['files', 'url', fileId],
    queryFn: () => previewUrl(fileId),
    staleTime: 4 * 60_000,
  });
  const [measured, setMeasured] = useState<{ width: number; height: number } | null>(null);
  const src = url.data?.url;
  useEffect(() => {
    if (src === undefined) return undefined;
    let live = true;
    const image = new Image();
    image.onload = () => {
      if (live) setMeasured({ width: image.naturalWidth, height: image.naturalHeight });
    };
    image.src = src;
    return () => {
      live = false;
    };
  }, [src]);
  if (measured === null || measured.width === 0 || measured.height === 0) return null;
  const wrongShape =
    Math.abs(measured.width / measured.height - size.width / size.height) /
      (size.width / size.height) >
    0.02;
  const tooSmall = !wrongShape && measured.width < size.width * 0.75;
  if (!wrongShape && !tooSmall) return null;
  return (
    <p role="status" className="text-xs text-destructive">
      {`${t('web.hero.uploaded')} ${String(measured.width)} × ${String(measured.height)} px. `}
      {wrongShape ? t('web.hero.wrongShape') : t('web.hero.tooSmall')}
    </p>
  );
}
