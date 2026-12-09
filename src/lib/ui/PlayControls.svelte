<script lang="ts">
  import { untrack } from 'svelte';
  import { frameCount } from '../model/operations';
  import type { EditorState } from './editor-state.svelte';
  import { LoopPlayer } from '../player/player';
  import { playbackRange } from './frame-selection';
  import Icon from './Icon.svelte';
  import { t } from '../i18n';

  let { editor }: { editor: EditorState } = $props();

  let player: LoopPlayer | null = null;
  let rafId = 0;
  // The frame being edited when playback started — where stop returns to,
  // whether the loop began there or (Multator) from the first frame.
  let resumeFrame = 0;
  /** The last step went past the loop's end — the animation came back round. */
  let lapped = false;

  function tick(now: number): void {
    // Whatever goes wrong inside one frame, the next one still gets scheduled.
    // A throw here used to end the loop for good: the frames froze, the button
    // still said "stop", and only a page reload brought playback back.
    try {
      player?.tick(now);
      // The frames run on the player's clock in both modes, as the reference's
      // `UpdatePlayFrame` does. Tied, every time the animation comes back round
      // the track is pulled to where this frame sits in it — so a track shorter
      // than the animation plays once and falls silent until the next pass
      // (the owner's call, against the reference: frame N is one point of the
      // track), and a longer one is heard only as far as the animation reaches.
      // The lap is the player's to say: a hitch of a whole lap lands on the
      // frame it left, and a two-frame loop never counted down past one.
      if (lapped && editor.audio.sync && editor.audio.hasTrack) {
        editor.audio.reseekAtLoop(editor.timing.start(editor.playbackFrame), editor.doc.frame_rate);
      }
      lapped = false;
    } catch (err) {
      console.warn('playback tick failed:', err);
    }
    rafId = requestAnimationFrame(tick);
  }

  /**
   * What Space plays right now: under Toonio a frame selection is the range,
   * and a one-frame document plays nothing at all.
   */
  const range = $derived(
    playbackRange(editor.activeFrame, editor.selection, frameCount(editor.doc), editor.ux, false),
  );
  const canPlay = $derived(editor.playing || range !== null);

  function play(fromActive = false): void {
    // `editor.playing` outlives this component — a remount during playback
    // leaves the flag set with no loop behind it. Trust the loop, not the flag.
    if (editor.playing && player !== null) {
      return;
    }
    const span = playbackRange(
      editor.activeFrame,
      editor.selection,
      frameCount(editor.doc),
      editor.ux,
      fromActive,
    );
    if (!span) {
      return;
    }
    // An open transform is applied first, as Space applies it: during the
    // preview nothing is written, and «Применить» pressed then lost it. Under
    // the lock the preview waits, the way a frame change does.
    if (!editor.leaveTransform()) {
      return;
    }
    if (editor.rasterStrokePending || editor.hasMountedTileSurface) {
      void editor.settleRasterStrokes()
        .then(() => editor.unmountActiveTileSurface())
        .then(() => {
          if (!editor.playing && !editor.rasterStrokePending && !editor.hasMountedTileSurface) {
            play(fromActive);
          }
        });
      return;
    }
    cancelAnimationFrame(rafId);
    resumeFrame = editor.activeFrame;
    const startFrame = span.first;
    player = new LoopPlayer({
      frameCount: frameCount(editor.doc),
      fps: editor.doc.frame_rate,
      startFrame,
      loopStart: span.start,
      loopEnd: span.end,
      onFrame: (frame, lap) => {
        editor.playbackFrame = frame;
        lapped ||= lap;
      },
    });
    editor.playbackFrame = startFrame;
    lapped = false;
    editor.audio.playFrom(editor.timing.start(startFrame), editor.doc.frame_rate);
    editor.playing = true;
    editor.stopPreview = stop;
    rafId = requestAnimationFrame(tick);
  }

  function stop(): void {
    cancelAnimationFrame(rafId);
    editor.audio.stop();
    // The reference defers an autosave until the preview is over; this is the
    // moment it is over, so a deferred write happens now rather than on the
    // next turn of the clock.
    editor.onStop?.();
    if (player) {
      player.stop();
      editor.activeFrame = resumeFrame;
      player = null;
    }
    editor.playing = false;
  }

  /**
   * Play/stop from the outside too — the reference binds Space to it, and
   * Shift+Space starts at the active frame inside the same range.
   */
  export function toggle(options: { fromActive?: boolean } = {}): void {
    // Same reason as in `play`: a set flag with no loop behind it is a stopped
    // preview, and pressing the key has to start it rather than stop nothing.
    if (editor.playing && player !== null) {
      stop();
    } else {
      play(options.fromActive === true);
    }
  }

  // Decoding a long track takes a second or two, and the draft list hands one
  // over on the way in — so the preview can be running before the sound is
  // ready. When it lands, it joins the frames that are already playing rather
  // than staying silent until the next press.
  // The tie switch too: a tied track that ran out stood silent, and untied
  // mid-preview it stayed so until the next press.
  // Tied mid-preview, a sounding track stood where the untied one had got to
  // until the lap came round: it is pulled to the frame at once.
  // Not in a hidden tab: a track that finished decoding there joined frames
  // that stand still (the sound waits with them; `onVisibility` brings it back).
  let tied: boolean | undefined;
  $effect(() => {
    const now = editor.audio.sync;
    const retied = now && tied === false;
    tied = now;
    if (!editor.audio.hasTrack || !editor.playing || document.hidden) {
      return;
    }
    if (!retied && untrack(() => editor.audio.sounding)) {
      return;
    }
    editor.audio.playFrom(untrack(() => editor.timing.start(editor.playbackFrame)), editor.doc.frame_rate);
  });

  // A file dropped mid-preview replaces the document, and `replaceDoc` clears
  // the flag behind this component's back: the loop ran on at 60 Hz under a
  // «play» key, reseeking a tied track at every lap. The flag is the truth
  // here; the frame to go back to belonged to the drawing that is gone.
  $effect(() => {
    if (editor.playing || !player) {
      return;
    }
    cancelAnimationFrame(rafId);
    untrack(() => editor.audio.stop());
    player = null;
  });

  // A hidden tab gets no frames (rAF stands still) while the element played
  // on — an untied track went round and round under a film nobody saw. The
  // sound waits with the frames and picks up on the way back (owner, after
  // the eighteenth audit). Only the preview this component runs.
  function onVisibility(): void {
    if (!editor.playing || !player) {
      return;
    }
    if (document.hidden) {
      editor.audio.stop();
    } else {
      // The frames wait too: the first tick back would leap the absence.
      player.rest();
      editor.audio.resume(editor.timing.start(editor.playbackFrame), editor.doc.frame_rate);
    }
  }

  // The sound refused mid-preview (the browser's autoplay rule, a file the
  // element will not play) wrote why into the «Звук» plate, which is shut
  // while one watches the frames: the preview went on mute with nothing said.
  // The canvas's live line says it. A new complaint only — the one left from
  // the last press is not news on the next.
  $effect(() => {
    const error = editor.audio.error;
    if (error && untrack(() => editor.playing)) {
      editor.canvasHint = { text: error };
    }
  });

  // Going mid-preview (the transport moved to another panel, the studio left)
  // ends the preview: only the clock used to go, and the track sounded on
  // under frozen frames with the flag still up.
  $effect(() => () => {
    if (player) {
      stop();
    }
    cancelAnimationFrame(rafId);
  });
</script>

<svelte:document onvisibilitychange={onVisibility} />

<button
  class="key play"
  class:playing={editor.playing}
  aria-disabled={!canPlay || undefined}
  onclick={() => toggle()}
  data-key={editor.keyLabel('play')}
  title={editor.keyHint(editor.playing ? t('play.title_stop') : t('play.title_play'), 'play')}
  aria-label={editor.playing ? t('play.stop') : t('play.play')}
  data-name={editor.playing ? t('play.stop_short') : t('play.play_short')}
>
  <Icon name={editor.playing ? 'stop' : 'play'} size={22} />
</button>

<style>
  /* Play leads the transport row like the reference ▶: wider than an icon
     key, and flips to a filled red key while previewing. */
  .play {
    min-width: 3.4rem;
  }
  .play.playing {
    background: var(--accent);
    border-color: transparent;
    color: var(--canvas);
  }
  @media (hover: hover) {
    .play.playing:hover {
      background: var(--accent);
      border-color: transparent;
    }
  }
</style>
