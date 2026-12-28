import { Button, StatusBadge } from '@elysium/ui';
import { Play } from 'lucide-react';
import { useState } from 'react';

import { ApiError } from '../../api.js';
import type { PhoneCallView } from './api.js';
import { recordingProblem, recordingUrl } from './api.js';
import { useTelT } from './messages.js';

/** The recording playing now: starting another pauses it, so two calls never talk at once. */
let playing: HTMLAudioElement | null = null;

/**
 * A call's recording (M47, D-841, D-858): the browser's own player streaming it from the Calls
 * route, which passes it on from Envo, so it can seek without loading the whole call first.
 * Nothing loads until Play is pressed. Only a person who may see the call gets it; when it does
 * not play, a one-byte request asks the server why, and a recording Envo no longer has says so.
 *
 * Play is a button of its own, and the player it opens has a width of its own (D-1074). The
 * player used to stand in every row at `width: 100%`, and a table that is short of room gives a
 * percentage-wide player no width at all: the calls list showed nothing to press, and no
 * recording could be heard.
 */
export function RecordingPlayer({
  call,
  startOpen = false,
}: {
  readonly call: PhoneCallView;
  /** The person has already asked to listen (the caller panel's own button): play at once. */
  readonly startOpen?: boolean;
}) {
  const t = useTelT();
  const [open, setOpen] = useState(startOpen);
  const [problem, setProblem] = useState<{ readonly gone: boolean; readonly message: string }>();

  if (!call.recording.playable) {
    return <StatusBadge tone="neutral">{t('tel.rec.none')}</StatusBadge>;
  }
  if (problem?.gone === true) {
    return <StatusBadge tone="neutral">{t('tel.rec.gone')}</StatusBadge>;
  }
  if (!open) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label={t('tel.rec.play')}
        onClick={() => setOpen(true)}
      >
        <Play aria-hidden="true" />
        {t('tel.rec.listen')}
      </Button>
    );
  }
  return (
    <span className="inline-flex flex-col gap-1">
      {/* The button that held the focus is gone: the player takes it, so a keyboard goes on. */}
      <audio
        ref={(node) => node?.focus()}
        controls
        autoPlay
        src={recordingUrl(call.id)}
        className="h-9 w-60 rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        aria-label={t('tel.rec.play')}
        onPlay={(event) => {
          if (playing !== event.currentTarget) playing?.pause();
          playing = event.currentTarget;
        }}
        onError={() => {
          void recordingProblem(call.id).then((error) => {
            setProblem({
              gone: error instanceof ApiError && error.code === 'TELEPHONY_RECORDING_UNAVAILABLE',
              message: error instanceof ApiError ? error.message : t('tel.failed'),
            });
          });
        }}
      />
      {problem === undefined ? null : (
        <span role="alert" className="text-xs text-destructive">
          {problem.message}
        </span>
      )}
    </span>
  );
}
