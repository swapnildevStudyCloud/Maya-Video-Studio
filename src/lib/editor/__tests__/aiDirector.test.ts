import { describe, expect, it } from 'vitest';
import {
  buildAiDirectorApplyActions,
  buildClipAnalysisCacheKey,
  buildSilenceRemovalPlan,
  canRedo,
  canUndo,
  collectSnapBoundaries,
  compileProjectToFfmpegPlan,
  createInitialEditorState,
  createVideoClipFromMeta,
  doesRequestNeedVisualUnderstanding,
  getProjectDuration,
  MAX_AI_DIRECTOR_ACTIONS,
  MAX_TEXT_CLIP_LENGTH,
  mapAnalysisToTimeline,
  parseFfmpegSceneDetectLogs,
  parseFfmpegSilenceDetectLogs,
  projectReducer,
  snapCutPointToBoundary,
  validateAiDirectorModelJson,
  type AiDirectorPlanItem,
  type ClipAnalysisResult,
  type MediaAsset,
  type TextClip,
  type VideoClip,
} from '../index';

function makeVideoAsset(id: string, name: string, duration: number): Extract<MediaAsset, { kind: 'video' }> {
  return {
    id,
    kind: 'video',
    name,
    size: 4_000_000,
    extension: 'mp4',
    file: new File([new Uint8Array(64)], name, { type: 'video/mp4' }),
    objectUrl: `blob:${id}`,
    duration,
    width: 1920,
    height: 1080,
  };
}

function makeStateWithTwoClips() {
  const assets = new Map<string, MediaAsset>();
  assets.set('a1', makeVideoAsset('a1', 'part1.mp4', 40));
  assets.set('a2', makeVideoAsset('a2', 'part2.mp4', 30));

  let state = createInitialEditorState();
  const c1 = createVideoClipFromMeta(
    {
      name: 'part1.mp4',
      size: 4_000_000,
      mimeType: 'video/mp4',
      extension: 'mp4',
      duration: 40,
      width: 1920,
      height: 1080,
    },
    'a1',
    0
  );
  const c2 = createVideoClipFromMeta(
    {
      name: 'part2.mp4',
      size: 4_000_000,
      mimeType: 'video/mp4',
      extension: 'mp4',
      duration: 30,
      width: 1920,
      height: 1080,
    },
    'a2',
    40
  );
  state = projectReducer(state, { type: 'ADD_CLIP', clip: c1 });
  state = projectReducer(state, { type: 'ADD_CLIP', clip: c2 });
  return { state, assets, c1, c2 };
}

describe('aiDirector plan validator, snapping, local analysis, and single-undo apply', () => {
  it('validates allowed actions, strips fences, clamps bounds/text/volume/actions cap', () => {
    const raw =
      '```json\n' +
      JSON.stringify({
        summary: 'Removed dead air and added intro title.',
        actions: [
          { type: 'cut_range', start: -5, end: 3 },
          { type: 'keep_range', start: 4, end: 999 },
          {
            type: 'add_text',
            text: '  Hello\n\tWorld ' + 'X'.repeat(150),
            start: 0,
            end: 2.5,
          },
          { type: 'set_transition', clipIndex: 9, transitionType: 'dissolve', duration: 9 },
          { type: 'set_volume', clipIndex: 0, volumePercent: 350, muted: false },
        ],
      }) +
      '\n```';

    const result = validateAiDirectorModelJson(raw, {
      totalDuration: 60,
      clipCount: 2,
      boundaries: [],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.plan.items).toHaveLength(5);
    expect(result.plan.items[0].payload).toEqual({ type: 'cut_range', start: 0, end: 3 });
    expect(result.plan.items[1].payload).toEqual({ type: 'keep_range', start: 4, end: 60 });

    const txtPayload = result.plan.items[2].payload;
    expect(txtPayload.type).toBe('add_text');
    if (txtPayload.type === 'add_text') {
      expect(txtPayload.text.length).toBe(MAX_TEXT_CLIP_LENGTH);
      expect(txtPayload.text).not.toContain('\n');
    }
    // Model text must NOT leak into checklist UI labels
    expect(result.plan.items[2].label).toBe('Add title 0–2.5 s');
    expect(result.plan.items[2].label).not.toContain('Hello');

    expect(result.plan.items[3].payload).toEqual({
      type: 'set_transition',
      clipIndex: 0, // clamped to clipCount - 2
      transitionType: 'dissolve',
      duration: 2, // clamped to MAX_TRANSITION_DURATION_SECONDS
    });
    expect(result.plan.items[4].payload).toEqual({
      type: 'set_volume',
      clipIndex: 0,
      volumePercent: 200, // clamped to MAX_VOLUME_PERCENT
      muted: false,
    });

    // Caps actions at MAX_AI_DIRECTOR_ACTIONS (100)
    const manyActions = Array.from({ length: MAX_AI_DIRECTOR_ACTIONS + 25 }, (_, i) => ({
      type: 'set_volume',
      volumePercent: 100 - (i % 20),
    }));
    const capped = validateAiDirectorModelJson(
      JSON.stringify({ summary: 'Many', actions: manyActions }),
      { totalDuration: 60, clipCount: 1, boundaries: [] }
    );
    expect(capped.ok).toBe(true);
    if (capped.ok) {
      expect(capped.plan.items).toHaveLength(MAX_AI_DIRECTOR_ACTIONS);
    }
  });

  it('rejects invalid JSON (marking retryable) and rejects unknown action types strictly', () => {
    const invalidJson = validateAiDirectorModelJson('not json at all', {
      totalDuration: 30,
      clipCount: 1,
      boundaries: [],
    });
    expect(invalidJson.ok).toBe(false);
    if (!invalidJson.ok) {
      expect(invalidJson.isInvalidJson).toBe(true);
    }

    const unknownAction = validateAiDirectorModelJson(
      JSON.stringify({
        summary: 'Bad',
        actions: [{ type: 'delete_everything_and_export' }],
      }),
      { totalDuration: 30, clipCount: 1, boundaries: [] }
    );
    expect(unknownAction.ok).toBe(false);
    if (!unknownAction.ok) {
      expect(unknownAction.isInvalidJson).toBe(false);
      expect(unknownAction.error).toContain('Unknown action type');
    }
  });

  it('snaps cut points to nearest silence or scene boundary within 0.5 s', () => {
    const boundaries = collectSnapBoundaries({
      silences: [{ start: 4.2, end: 7.8 }],
      scenes: [12.5],
    });

    expect(snapCutPointToBoundary(4.45, boundaries)).toBeCloseTo(4.2, 5);
    expect(snapCutPointToBoundary(7.4, boundaries)).toBeCloseTo(7.8, 5);
    expect(snapCutPointToBoundary(12.9, boundaries)).toBeCloseTo(12.5, 5);
    // > 0.5 s away stays unchanged
    expect(snapCutPointToBoundary(10.0, boundaries)).toBeCloseTo(10.0, 5);

    const parsed = validateAiDirectorModelJson(
      JSON.stringify({
        summary: 'Snapped cut',
        actions: [{ type: 'cut_range', start: 4.45, end: 7.45 }],
      }),
      { totalDuration: 20, clipCount: 1, boundaries }
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.plan.items[0].payload).toEqual({
        type: 'cut_range',
        start: 4.2,
        end: 7.8,
      });
    }
  });

  it('parses ffmpeg silencedetect and scene showinfo logs and maps cached analysis to timeline', () => {
    const silenceLogs = [
      '[silencedetect @ 0x1] silence_start: 1.500',
      '[silencedetect @ 0x1] silence_end: 3.250 | silence_duration: 1.750',
      '[silencedetect @ 0x1] silence_start: 8.500',
    ];
    const silences = parseFfmpegSilenceDetectLogs(silenceLogs, 10);
    expect(silences).toEqual([
      { start: 1.5, end: 3.25 },
      { start: 8.5, end: 10 },
    ]);

    const sceneLogs = [
      '[Parsed_showinfo_2 @ 0x1] n: 0 pts: 100 pts_time:2.400000 pos:123',
      '[Parsed_showinfo_2 @ 0x1] n: 1 pts: 105 pts_time:2.450000 pos:124', // deduped (<0.15s)
      '[Parsed_showinfo_2 @ 0x1] n: 2 pts: 300 pts_time:6.750000 pos:400',
    ];
    expect(parseFfmpegSceneDetectLogs(sceneLogs, 10)).toEqual([2.4, 6.75]);

    const asset = makeVideoAsset('a1', 'raw.mp4', 20);
    const cacheKey = buildClipAnalysisCacheKey(asset);
    const cache = new Map<string, ClipAnalysisResult>([
      [
        cacheKey,
        {
          cacheKey,
          assetId: 'a1',
          duration: 20,
          silences: [{ start: 5, end: 8 }],
          scenes: [10],
          analyzedAt: 1000,
        },
      ],
    ]);

    // Clip uses sourceOffset=4, start=2 on timeline -> source 5..8 maps to timeline 3..6, scene 10 maps to 8
    const trimmedClip: VideoClip = {
      ...createVideoClipFromMeta(
        {
          name: 'raw.mp4',
          size: 4_000_000,
          mimeType: 'video/mp4',
          extension: 'mp4',
          duration: 20,
          width: 1920,
          height: 1080,
        },
        'a1',
        2
      ),
      sourceOffset: 4,
      duration: 10,
    };

    const mapped = mapAnalysisToTimeline([trimmedClip], cache);
    expect(mapped.silences).toEqual([{ start: 3, end: 6 }]);
    expect(mapped.scenes).toEqual([8]);
  });

  it('builds a local silence-removal plan and applies cuts, text, volume, and transition in ONE undo step', () => {
    const { state, assets } = makeStateWithTwoClips(); // 40s + 30s = 70s

    // Local silence removal works without Gemini
    const silencePlan = buildSilenceRemovalPlan(
      state.history.present.tracks.find((t) => t.kind === 'video')!.clips as VideoClip[],
      [
        { start: 0, end: 2 }, // trim left of clip 1
        { start: 10, end: 14 }, // middle cut in clip 1
        { start: 50, end: 55 }, // middle cut in clip 2
      ]
    );
    expect(silencePlan.source).toBe('local');
    expect(silencePlan.items).toHaveLength(1);
    expect(silencePlan.items[0].label).toBe('Remove 3 silences (saves 11 s)');

    // Combine silence removal + add_text + set_transition + set_volume + unchecked item
    const reviewItems: AiDirectorPlanItem[] = [
      ...silencePlan.items,
      {
        id: 'txt_1',
        label: 'Add title 0–2 s',
        checked: true,
        payload: { type: 'add_text', text: 'Intro Title', start: 0, end: 2 },
      },
      {
        id: 'vol_1',
        label: 'Set clip 1 volume to 75%',
        checked: true,
        payload: { type: 'set_volume', clipIndex: 0, volumePercent: 75 },
      },
      {
        id: 'tr_1',
        label: 'Set Dissolve transition after clip 1 (0.5 s)',
        checked: true,
        payload: {
          type: 'set_transition',
          clipIndex: 0,
          transitionType: 'dissolve',
          duration: 0.5,
        },
      },
      {
        id: 'unchecked_cut',
        label: 'Unchecked cut',
        checked: false,
        payload: { type: 'cut_range', start: 20, end: 25 },
      },
    ];

    const actions = buildAiDirectorApplyActions(state, reviewItems);
    expect(actions[0]?.type).toBe('BEGIN_EDIT_TRANSACTION');
    // Verify only allowed existing reducer actions are emitted
    const allowedActionNames = new Set([
      'BEGIN_EDIT_TRANSACTION',
      'COMMIT_EDIT_TRANSACTION',
      'SET_PLAYHEAD',
      'SPLIT_CLIP_AT_PLAYHEAD',
      'DELETE_CLIP',
      'ADD_CLIP',
      'RESIZE_CLIP',
      'MOVE_CLIP',
      'REORDER_VIDEO_CLIP',
      'SET_VIDEO_TRANSITION',
      'UPDATE_CLIP_PROPS',
      'SET_CAPTION_CLIPS',
    ]);
    for (const act of actions) {
      expect(allowedActionNames.has(act.type)).toBe(true);
    }

    let afterApply = state;
    for (const act of actions) {
      afterApply = projectReducer(afterApply, act);
    }

    // Original 70s minus 11s silences minus 0.5s dissolve overlap = 58.5s
    expect(getProjectDuration(afterApply.history.present)).toBeCloseTo(58.5, 2);

    const afterVideoClips = afterApply.history.present.tracks.find((t) => t.kind === 'video')!
      .clips as VideoClip[];
    expect(afterVideoClips.length).toBe(4);
    expect(afterVideoClips[0].sourceOffset).toBeCloseTo(2, 3);
    expect(afterVideoClips[0].volumePercent).toBe(75);
    expect(afterVideoClips[0].transitionOut).toEqual({ type: 'dissolve', duration: 0.5 });

    const afterTextClips = afterApply.history.present.tracks
      .filter((t) => t.kind === 'text')
      .flatMap((t) => t.clips as TextClip[]);
    expect(afterTextClips).toHaveLength(1);
    expect(afterTextClips[0].text).toBe('Intro Title');

    // Timeline compiles cleanly for export (never auto-exported, but ready)
    const compiled = compileProjectToFfmpegPlan({
      project: afterApply.history.present,
      assets,
    });
    expect(compiled.outputDuration).toBeCloseTo(58.5, 2);

    // ONE undo step reverts the entire AI Director plan
    expect(canUndo(afterApply.history)).toBe(true);
    const undone = projectReducer(afterApply, { type: 'UNDO' });
    expect(getProjectDuration(undone.history.present)).toBeCloseTo(70, 3);
    expect(undone.history.present.tracks.find((t) => t.kind === 'video')!.clips).toHaveLength(2);
    expect(
      undone.history.present.tracks.filter((t) => t.kind === 'text').flatMap((t) => t.clips)
    ).toHaveLength(0);

    // One redo restores it cleanly
    expect(canRedo(undone.history)).toBe(true);
    const redone = projectReducer(undone, { type: 'REDO' });
    expect(getProjectDuration(redone.history.present)).toBeCloseTo(58.5, 2);
  });

  it('supports multiple keep_range highlights and auto-captions in one undo step', () => {
    const { state } = makeStateWithTwoClips(); // 70s total
    const actions = buildAiDirectorApplyActions(state, [
      {
        id: 'k1',
        label: 'Keep 10–22 s',
        checked: true,
        payload: { type: 'keep_range', start: 10, end: 22 }, // 12s
      },
      {
        id: 'k2',
        label: 'Keep 45–63 s',
        checked: true,
        payload: { type: 'keep_range', start: 45, end: 63 }, // 18s
      },
      {
        id: 'cap',
        label: 'Add 1 auto caption',
        checked: true,
        payload: {
          type: 'set_captions',
          captions: [{ id: 'c0', start: 0, end: 2, text: 'Highlight reel' }],
          timelineOffset: 0,
        },
      },
    ]);

    let next = state;
    for (const a of actions) {
      next = projectReducer(next, a);
    }

    expect(getProjectDuration(next.history.present)).toBeCloseTo(30, 2);
    const caps = next.history.present.tracks
      .filter((t) => t.kind === 'captions')
      .flatMap((t) => t.clips as TextClip[]);
    expect(caps).toHaveLength(1);
    expect(caps[0].text).toBe('Highlight reel');

    const undone = projectReducer(next, { type: 'UNDO' });
    expect(getProjectDuration(undone.history.present)).toBeCloseTo(70, 3);
    expect(
      undone.history.present.tracks.filter((t) => t.kind === 'captions').flatMap((t) => t.clips)
    ).toHaveLength(0);
  });

  it('detects when a prompt needs visual understanding before sending video proxy', () => {
    expect(doesRequestNeedVisualUnderstanding('cut whenever my face looks away from camera')).toBe(
      true
    );
    expect(doesRequestNeedVisualUnderstanding('keep the close-up product shots')).toBe(true);
    expect(
      doesRequestNeedVisualUnderstanding('remove silences and mistakes, keep best 30 seconds')
    ).toBe(false);
  });
});
