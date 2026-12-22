import { GoogleGenAI, Type } from '@google/genai';
import { GEMINI_MODEL, toFriendlyGeminiError } from './captions';
import {
  getProjectDuration,
  nextProjectId,
  projectReducer,
  type ProjectAction,
  type ProjectEditorState,
} from './projectReducer';
import {
  ALLOWED_VIDEO_TRANSITIONS,
  DEFAULT_TRANSITION_DURATION_SECONDS,
  MAX_GEMINI_INLINE_BYTES,
  MAX_TEXT_CLIP_LENGTH,
  MAX_TRANSITION_DURATION_SECONDS,
  MAX_VIDEO_TRACK_CLIPS,
  MAX_VOLUME_PERCENT,
  MIN_CLIP_DURATION_SECONDS,
  MIN_TRANSITION_DURATION_SECONDS,
  MIN_VOLUME_PERCENT,
  type CaptionSegment,
  type MediaAsset,
  type ProjectState,
  type TextClip,
  type VideoClip,
  type VideoTransitionType,
} from './types';

export const MAX_AI_DIRECTOR_ACTIONS = 100;
export const AI_DIRECTOR_SNAP_TOLERANCE_SECONDS = 0.5;
export const AI_DIRECTOR_MIN_SILENCE_REMOVE_SECONDS = 0.2;
export const MAX_AI_DIRECTOR_PROXY_BYTES = MAX_GEMINI_INLINE_BYTES; // 15 MB

export type AiDirectorProgressStep = 'idle' | 'analyzing' | 'asking' | 'building';

export type AiDirectorPresetId =
  | 'remove-silences'
  | 'remove-filler'
  | 'highlights-30'
  | 'highlights-60'
  | 'auto-captions';

export interface AiDirectorTimeRange {
  start: number;
  end: number;
}

export interface ClipAnalysisResult {
  cacheKey: string;
  assetId: string;
  duration: number;
  silences: AiDirectorTimeRange[];
  scenes: number[];
  analyzedAt: number;
}

export type AiDirectorAction =
  | { type: 'keep_range'; start: number; end: number }
  | { type: 'cut_range'; start: number; end: number }
  | { type: 'add_text'; text: string; start: number; end: number }
  | {
      type: 'set_transition';
      clipIndex: number;
      transitionType: VideoTransitionType;
      duration: number;
    }
  | {
      type: 'set_volume';
      clipIndex?: number;
      volumePercent: number;
      muted?: boolean;
    };

export type AiDirectorPlanItemPayload =
  | AiDirectorAction
  | {
      type: 'remove_silences_batch';
      ranges: AiDirectorTimeRange[];
      savedSeconds: number;
    }
  | {
      type: 'set_captions';
      captions: CaptionSegment[];
      timelineOffset: number;
    };

export interface AiDirectorPlanItem {
  id: string;
  label: string;
  checked: boolean;
  payload: AiDirectorPlanItemPayload;
}

export interface ValidatedAiDirectorPlan {
  summary: string;
  items: AiDirectorPlanItem[];
  source: 'local' | 'gemini';
}

export type AiDirectorParseResult =
  | { ok: true; plan: ValidatedAiDirectorPlan }
  | { ok: false; error: string; isInvalidJson: boolean };

const ALLOWED_AI_ACTION_TYPES = new Set([
  'keep_range',
  'cut_range',
  'add_text',
  'set_transition',
  'set_volume',
]);

const TRANSITION_LABELS: Record<VideoTransitionType, string> = {
  none: 'None',
  fade: 'Fade',
  dissolve: 'Dissolve',
  'wipe-left': 'Wipe Left',
  'wipe-right': 'Wipe Right',
  'slide-left': 'Slide Left',
  'slide-right': 'Slide Right',
};

const VISUAL_UNDERSTANDING_PATTERNS: RegExp[] = [
  /\b(visual|visually|see|look|looking|watch|appear|appearing|shown|show when)\b/i,
  /\b(on[- ]screen|camera|angle|close[- ]?up|wide shot|frame|frames|scene where)\b/i,
  /\b(face|facial|smile|smiling|person|people|speaker|outfit|shirt|clothes)\b/i,
  /\b(product|object|car|logo|text on video|b[- ]?roll|screen recording|slide)\b/i,
  /\b(dark|bright|blurry|shaky|out of focus|action|gesture|pointing)\b/i,
];

export function buildClipAnalysisCacheKey(asset: Extract<MediaAsset, { kind: 'video' }>): string {
  return `${asset.id}:${asset.size}:${asset.duration.toFixed(3)}`;
}

export function doesRequestNeedVisualUnderstanding(requestText: string): boolean {
  const trimmed = requestText.trim();
  if (!trimmed) return false;
  return VISUAL_UNDERSTANDING_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function formatShortSeconds(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  if (Math.abs(safe - Math.round(safe)) < 0.05) {
    return `${Math.round(safe)}`;
  }
  return safe.toFixed(1);
}

function formatRangeLabel(start: number, end: number): string {
  return `${formatShortSeconds(start)}–${formatShortSeconds(end)} s`;
}

function sanitizePlainSummary(raw: unknown): string {
  if (typeof raw !== 'string') return 'Suggested timeline edit plan.';
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
  return cleaned || 'Suggested timeline edit plan.';
}

export function sanitizeAiDirectorTextOverlay(raw: string): string {
  return raw
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT_CLIP_LENGTH);
}

/**
 * Merges overlapping or adjacent intervals sorted ascending by start.
 */
export function mergeTimeRanges(
  ranges: AiDirectorTimeRange[],
  mergeGapSeconds = 0.05
): AiDirectorTimeRange[] {
  if (ranges.length === 0) return [];
  const valid = ranges
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start)
    .map((r) => ({ start: Math.max(0, r.start), end: Math.max(0, r.end) }))
    .sort((a, b) => (a.start !== b.start ? a.start - b.start : a.end - b.end));

  if (valid.length === 0) return [];
  const merged: AiDirectorTimeRange[] = [{ ...valid[0] }];
  for (let i = 1; i < valid.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = valid[i];
    if (curr.start <= prev.end + mergeGapSeconds) {
      prev.end = Math.max(prev.end, curr.end);
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

/**
 * Parses ffmpeg `silencedetect` stderr/log lines into source-time silence intervals.
 */
export function parseFfmpegSilenceDetectLogs(
  lines: string[],
  maxDuration: number
): AiDirectorTimeRange[] {
  if (!Number.isFinite(maxDuration) || maxDuration <= 0) return [];
  const ranges: AiDirectorTimeRange[] = [];
  let openStart: number | null = null;

  for (const line of lines) {
    const startMatch = line.match(/silence_start:\s*([-+]?\d*\.?\d+)/i);
    if (startMatch) {
      const val = Number(startMatch[1]);
      if (Number.isFinite(val)) {
        openStart = Math.max(0, Math.min(maxDuration, val));
      }
      continue;
    }

    const endMatch = line.match(/silence_end:\s*([-+]?\d*\.?\d+)/i);
    if (endMatch) {
      const val = Number(endMatch[1]);
      if (Number.isFinite(val)) {
        const clampedEnd = Math.max(0, Math.min(maxDuration, val));
        const startVal = openStart !== null ? openStart : Math.max(0, clampedEnd - 0.5);
        if (clampedEnd - startVal >= AI_DIRECTOR_MIN_SILENCE_REMOVE_SECONDS) {
          ranges.push({ start: startVal, end: clampedEnd });
        }
        openStart = null;
      }
    }
  }

  if (openStart !== null && maxDuration - openStart >= AI_DIRECTOR_MIN_SILENCE_REMOVE_SECONDS) {
    ranges.push({ start: openStart, end: maxDuration });
  }

  return mergeTimeRanges(ranges, 0.05);
}

/**
 * Parses ffmpeg `showinfo` stderr/log lines from `select='gt(scene,...)'` into sorted timestamps.
 */
export function parseFfmpegSceneDetectLogs(lines: string[], maxDuration: number): number[] {
  if (!Number.isFinite(maxDuration) || maxDuration <= 0) return [];
  const rawTimes: number[] = [];

  for (const line of lines) {
    if (!line.includes('showinfo') || !line.includes('pts_time:')) continue;
    const match = line.match(/pts_time:\s*([-+]?\d*\.?\d+)/);
    if (!match) continue;
    const val = Number(match[1]);
    if (Number.isFinite(val) && val > 0.05 && val < maxDuration - 0.05) {
      rawTimes.push(val);
    }
  }

  rawTimes.sort((a, b) => a - b);
  const deduped: number[] = [];
  for (const t of rawTimes) {
    if (deduped.length === 0 || t - deduped[deduped.length - 1] >= 0.15) {
      deduped.push(Number(t.toFixed(3)));
    }
  }
  return deduped;
}

/**
 * Maps cached source-file silences and scenes onto the active timeline VideoTrack coordinates.
 */
export function mapAnalysisToTimeline(
  videoClips: VideoClip[],
  cache: Map<string, ClipAnalysisResult>
): { silences: AiDirectorTimeRange[]; scenes: number[] } {
  const silences: AiDirectorTimeRange[] = [];
  const scenes: number[] = [];

  for (const clip of videoClips) {
    const entry = Array.from(cache.values()).find((item) => item.assetId === clip.assetId);
    if (!entry) continue;

    const speed = clip.speed > 0 ? clip.speed : 1;
    const srcStart = clip.sourceOffset;
    const srcEnd = clip.sourceOffset + clip.duration * speed;

    for (const s of entry.silences) {
      const ovStart = Math.max(srcStart, s.start);
      const ovEnd = Math.min(srcEnd, s.end);
      if (ovEnd <= ovStart) continue;
      const tlStart = clip.start + (ovStart - srcStart) / speed;
      const tlEnd = clip.start + (ovEnd - srcStart) / speed;
      if (tlEnd - tlStart >= AI_DIRECTOR_MIN_SILENCE_REMOVE_SECONDS) {
        silences.push({
          start: Number(tlStart.toFixed(3)),
          end: Number(tlEnd.toFixed(3)),
        });
      }
    }

    for (const sc of entry.scenes) {
      if (sc > srcStart + 0.05 && sc < srcEnd - 0.05) {
        const tlTime = clip.start + (sc - srcStart) / speed;
        scenes.push(Number(tlTime.toFixed(3)));
      }
    }
  }

  scenes.sort((a, b) => a - b);
  return {
    silences: mergeTimeRanges(silences, 0.05),
    scenes,
  };
}

export function collectSnapBoundaries(analysis: {
  silences: AiDirectorTimeRange[];
  scenes: number[];
}): number[] {
  const pts: number[] = [];
  for (const s of analysis.silences) {
    pts.push(s.start, s.end);
  }
  for (const sc of analysis.scenes) {
    pts.push(sc);
  }
  pts.sort((a, b) => a - b);
  const deduped: number[] = [];
  for (const p of pts) {
    if (Number.isFinite(p) && (deduped.length === 0 || Math.abs(p - deduped[deduped.length - 1]) > 1e-4)) {
      deduped.push(p);
    }
  }
  return deduped;
}

/**
 * Snaps a proposed cut point to the nearest detected silence or scene boundary within tolerance (0.5 s).
 */
export function snapCutPointToBoundary(
  time: number,
  boundaries: number[],
  toleranceSeconds = AI_DIRECTOR_SNAP_TOLERANCE_SECONDS
): number {
  if (!Number.isFinite(time) || boundaries.length === 0) return time;
  let best = time;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const b of boundaries) {
    if (!Number.isFinite(b)) continue;
    const dist = Math.abs(b - time);
    if (dist <= toleranceSeconds + 1e-9 && dist < bestDist) {
      bestDist = dist;
      best = b;
    }
  }
  return best;
}

/**
 * Builds a deterministic, Gemini-free plan to remove detected silences across Video track clips.
 */
export function buildSilenceRemovalPlan(
  videoClips: VideoClip[],
  timelineSilences: AiDirectorTimeRange[]
): ValidatedAiDirectorPlan {
  if (videoClips.length === 0 || timelineSilences.length === 0) {
    return {
      summary: 'No removable silences longer than 0.4 s were detected.',
      items: [],
      source: 'local',
    };
  }

  const clipSafeRanges: AiDirectorTimeRange[] = [];
  const merged = mergeTimeRanges(timelineSilences, 0.05);

  for (const clip of videoClips) {
    const clipStart = clip.start;
    const clipEnd = clip.start + clip.duration;
    let remainingInClip = clip.duration;

    const overlapping = merged
      .map((s) => ({
        start: Math.max(clipStart, s.start),
        end: Math.min(clipEnd, s.end),
      }))
      .filter((s) => s.end - s.start >= AI_DIRECTOR_MIN_SILENCE_REMOVE_SECONDS);

    for (const s of overlapping) {
      let cutStart = s.start;
      let cutEnd = s.end;
      const cutDur = cutEnd - cutStart;

      // Ensure at least MIN_CLIP_DURATION_SECONDS stays in the clip unless multiple clips exist
      if (remainingInClip - cutDur < MIN_CLIP_DURATION_SECONDS) {
        if (videoClips.length === 1) {
          const maxRemovable = Math.max(0, remainingInClip - MIN_CLIP_DURATION_SECONDS);
          if (maxRemovable < AI_DIRECTOR_MIN_SILENCE_REMOVE_SECONDS) continue;
          cutEnd = cutStart + maxRemovable;
        }
      }

      if (cutEnd - cutStart >= AI_DIRECTOR_MIN_SILENCE_REMOVE_SECONDS) {
        clipSafeRanges.push({
          start: Number(cutStart.toFixed(3)),
          end: Number(cutEnd.toFixed(3)),
        });
        remainingInClip -= cutEnd - cutStart;
      }
    }
  }

  if (clipSafeRanges.length === 0) {
    return {
      summary: 'No removable silences longer than 0.4 s were detected.',
      items: [],
      source: 'local',
    };
  }

  const normalizedRanges = mergeTimeRanges(clipSafeRanges, 0.02);
  const savedSeconds = normalizedRanges.reduce((sum, r) => sum + (r.end - r.start), 0);
  const count = normalizedRanges.length;

  return {
    summary: `Detected ${count} ${count === 1 ? 'silence' : 'silences'} totaling ${formatShortSeconds(savedSeconds)} s.`,
    source: 'local',
    items: [
      {
        id: 'ai_silence_batch',
        label: `Remove ${count} ${count === 1 ? 'silence' : 'silences'} (saves ${formatShortSeconds(savedSeconds)} s)`,
        checked: true,
        payload: {
          type: 'remove_silences_batch',
          ranges: normalizedRanges,
          savedSeconds,
        },
      },
    ],
  };
}

function extractJsonObjectText(raw: string): string {
  let cleaned = raw.trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  if (cleaned.startsWith('{')) {
    return cleaned;
  }
  const startIdx = cleaned.indexOf('{');
  const endIdx = cleaned.lastIndexOf('}');
  if (startIdx >= 0 && endIdx > startIdx) {
    return cleaned.slice(startIdx, endIdx + 1);
  }
  return cleaned;
}

function formatChecklistLabel(action: AiDirectorAction): string {
  switch (action.type) {
    case 'keep_range':
      return `Keep segment ${formatRangeLabel(action.start, action.end)}`;
    case 'cut_range':
      return `Cut ${formatRangeLabel(action.start, action.end)} (saves ${formatShortSeconds(action.end - action.start)} s)`;
    case 'add_text':
      // Intentionally do not place model text outside the TextClip path
      return `Add title ${formatRangeLabel(action.start, action.end)}`;
    case 'set_transition': {
      const trName = TRANSITION_LABELS[action.transitionType] ?? action.transitionType;
      return `Set ${trName} transition after clip ${action.clipIndex + 1} (${formatShortSeconds(action.duration)} s)`;
    }
    case 'set_volume': {
      const target =
        typeof action.clipIndex === 'number' ? `clip ${action.clipIndex + 1}` : 'all clips';
      if (action.muted) {
        return `Mute audio on ${target}`;
      }
      return `Set ${target} volume to ${action.volumePercent}%`;
    }
  }
}

/**
 * Strictly parses untrusted Gemini JSON output into validated, clamped, snapped AI Director actions.
 */
export function validateAiDirectorModelJson(
  rawText: string,
  context: {
    totalDuration: number;
    clipCount: number;
    boundaries: number[];
  }
): AiDirectorParseResult {
  const { totalDuration, clipCount, boundaries } = context;
  if (!Number.isFinite(totalDuration) || totalDuration <= 0 || clipCount <= 0) {
    return {
      ok: false,
      error: 'Add at least one video clip to the timeline first.',
      isInvalidJson: false,
    };
  }

  const candidateJson = extractJsonObjectText(rawText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidateJson);
  } catch {
    return {
      ok: false,
      error: 'Gemini did not return valid JSON for the edit plan.',
      isInvalidJson: true,
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      error: 'Edit plan response must be a JSON object with summary and actions.',
      isInvalidJson: true,
    };
  }

  const record = parsed as Record<string, unknown>;
  if (!Array.isArray(record.actions)) {
    return {
      ok: false,
      error: 'Edit plan response must include an actions array.',
      isInvalidJson: true,
    };
  }

  const summary = sanitizePlainSummary(record.summary);
  const cappedRawActions = record.actions.slice(0, MAX_AI_DIRECTOR_ACTIONS);
  const items: AiDirectorPlanItem[] = [];

  for (let i = 0; i < cappedRawActions.length; i++) {
    const rawEntry = cappedRawActions[i];
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      return {
        ok: false,
        error: `Action at index ${i} must be an object.`,
        isInvalidJson: false,
      };
    }

    const actionRec = rawEntry as Record<string, unknown>;
    const actionType = actionRec.type;
    if (typeof actionType !== 'string' || !ALLOWED_AI_ACTION_TYPES.has(actionType)) {
      const safeType = typeof actionType === 'string' ? actionType.slice(0, 40) : typeof actionType;
      return {
        ok: false,
        error: `Unknown action type "${safeType}".`,
        isInvalidJson: false,
      };
    }

    if (actionType === 'keep_range' || actionType === 'cut_range') {
      const rawStart = Number(actionRec.start);
      const rawEnd = Number(actionRec.end);
      if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) {
        return {
          ok: false,
          error: `Action ${i} (${actionType}) has non-numeric start or end.`,
          isInvalidJson: false,
        };
      }

      const clampedStart = Math.max(0, Math.min(totalDuration, rawStart));
      const clampedEnd = Math.max(0, Math.min(totalDuration, rawEnd));
      if (clampedEnd <= clampedStart) continue;

      let snappedStart = Math.max(
        0,
        Math.min(totalDuration, snapCutPointToBoundary(clampedStart, boundaries))
      );
      let snappedEnd = Math.max(
        0,
        Math.min(totalDuration, snapCutPointToBoundary(clampedEnd, boundaries))
      );
      if (snappedEnd - snappedStart < MIN_CLIP_DURATION_SECONDS) {
        snappedStart = clampedStart;
        snappedEnd = clampedEnd;
      }
      if (snappedEnd - snappedStart < MIN_CLIP_DURATION_SECONDS) continue;

      const validatedAction: AiDirectorAction = {
        type: actionType,
        start: Number(snappedStart.toFixed(3)),
        end: Number(snappedEnd.toFixed(3)),
      };
      items.push({
        id: `ai_act_${i}`,
        label: formatChecklistLabel(validatedAction),
        checked: true,
        payload: validatedAction,
      });
    } else if (actionType === 'add_text') {
      if (typeof actionRec.text !== 'string') {
        return {
          ok: false,
          error: `Action ${i} (add_text) must include a string text field.`,
          isInvalidJson: false,
        };
      }
      const text = sanitizeAiDirectorTextOverlay(actionRec.text);
      if (!text) continue;

      const rawStart = Number(actionRec.start);
      const rawEnd = Number(actionRec.end);
      if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) {
        return {
          ok: false,
          error: `Action ${i} (add_text) has non-numeric start or end.`,
          isInvalidJson: false,
        };
      }

      const start = Math.max(0, Math.min(Math.max(0, totalDuration - MIN_CLIP_DURATION_SECONDS), rawStart));
      let end = Math.max(0, Math.min(totalDuration, rawEnd));
      if (end <= start) {
        end = Math.min(totalDuration, start + Math.max(MIN_CLIP_DURATION_SECONDS, 2));
      }
      if (end - start < MIN_CLIP_DURATION_SECONDS) continue;

      const validatedAction: AiDirectorAction = {
        type: 'add_text',
        text,
        start: Number(start.toFixed(3)),
        end: Number(end.toFixed(3)),
      };
      items.push({
        id: `ai_act_${i}`,
        label: formatChecklistLabel(validatedAction),
        checked: true,
        payload: validatedAction,
      });
    } else if (actionType === 'set_transition') {
      if (clipCount < 2) continue;
      const rawClipIndex = Number(actionRec.clipIndex);
      if (!Number.isFinite(rawClipIndex)) {
        return {
          ok: false,
          error: `Action ${i} (set_transition) requires a numeric clipIndex.`,
          isInvalidJson: false,
        };
      }
      const clipIndex = Math.max(0, Math.min(clipCount - 2, Math.round(rawClipIndex)));

      const rawTr = actionRec.transitionType;
      const transitionType: VideoTransitionType =
        typeof rawTr === 'string' && ALLOWED_VIDEO_TRANSITIONS.includes(rawTr as VideoTransitionType)
          ? (rawTr as VideoTransitionType)
          : 'dissolve';

      const rawDuration =
        actionRec.duration !== undefined ? Number(actionRec.duration) : DEFAULT_TRANSITION_DURATION_SECONDS;
      const duration = Number.isFinite(rawDuration)
        ? Math.max(
            MIN_TRANSITION_DURATION_SECONDS,
            Math.min(MAX_TRANSITION_DURATION_SECONDS, Number(rawDuration.toFixed(2)))
          )
        : DEFAULT_TRANSITION_DURATION_SECONDS;

      const validatedAction: AiDirectorAction = {
        type: 'set_transition',
        clipIndex,
        transitionType,
        duration,
      };
      items.push({
        id: `ai_act_${i}`,
        label: formatChecklistLabel(validatedAction),
        checked: true,
        payload: validatedAction,
      });
    } else if (actionType === 'set_volume') {
      const rawVol = Number(actionRec.volumePercent);
      if (!Number.isFinite(rawVol)) {
        return {
          ok: false,
          error: `Action ${i} (set_volume) requires a numeric volumePercent.`,
          isInvalidJson: false,
        };
      }
      const volumePercent = Math.max(
        MIN_VOLUME_PERCENT,
        Math.min(MAX_VOLUME_PERCENT, Math.round(rawVol))
      );

      let clipIndex: number | undefined;
      if (actionRec.clipIndex !== undefined && actionRec.clipIndex !== null) {
        const idx = Number(actionRec.clipIndex);
        if (Number.isFinite(idx) && idx >= 0 && idx < clipCount) {
          clipIndex = Math.round(idx);
        }
      }

      const muted = typeof actionRec.muted === 'boolean' ? actionRec.muted : undefined;
      const validatedAction: AiDirectorAction = {
        type: 'set_volume',
        ...(clipIndex !== undefined ? { clipIndex } : {}),
        volumePercent,
        ...(muted !== undefined ? { muted } : {}),
      };
      items.push({
        id: `ai_act_${i}`,
        label: formatChecklistLabel(validatedAction),
        checked: true,
        payload: validatedAction,
      });
    }
  }

  return {
    ok: true,
    plan: {
      summary,
      items,
      source: 'gemini',
    },
  };
}

function mapOriginalTimeAfterRemovals(
  time: number,
  removedIntervalsDescOrAsc: AiDirectorTimeRange[],
  postCutDuration: number
): number {
  const sorted = [...removedIntervalsDescOrAsc].sort((a, b) => a.start - b.start);
  let removedBefore = 0;
  for (const r of sorted) {
    if (time <= r.start) break;
    if (time >= r.end) {
      removedBefore += r.end - r.start;
    } else {
      removedBefore += time - r.start;
      break;
    }
  }
  return Math.max(0, Math.min(postCutDuration, time - removedBefore));
}

/**
 * Converts checked AI Director plan items into a single-undo-step sequence of EXISTING reducer actions
 * wrapped in BEGIN_EDIT_TRANSACTION / COMMIT_EDIT_TRANSACTION.
 */
export function buildAiDirectorApplyActions(
  editorState: ProjectEditorState,
  selectedItems: AiDirectorPlanItem[]
): ProjectAction[] {
  const activeItems = selectedItems.filter((item) => item.checked);
  if (activeItems.length === 0) return [];

  const initialProject = editorState.history.present;
  const initialVideoTrack = initialProject.tracks.find((t) => t.kind === 'video');
  const initialVideoClips = (initialVideoTrack?.clips ?? []).filter(
    (c): c is VideoClip => c.type === 'video'
  );
  const originalDuration = getProjectDuration(initialProject);

  // Collect removal ranges from cut_range, remove_silences_batch, and complement of keep_range
  const cutRanges: AiDirectorTimeRange[] = [];
  const keepRanges: AiDirectorTimeRange[] = [];
  const textActions: Array<Extract<AiDirectorAction, { type: 'add_text' }>> = [];
  const transitionActions: Array<Extract<AiDirectorAction, { type: 'set_transition' }>> = [];
  const volumeActions: Array<Extract<AiDirectorAction, { type: 'set_volume' }>> = [];
  const captionBatches: Array<Extract<AiDirectorPlanItemPayload, { type: 'set_captions' }>> = [];

  for (const item of activeItems) {
    const p = item.payload;
    if (p.type === 'remove_silences_batch') {
      cutRanges.push(...p.ranges);
    } else if (p.type === 'cut_range') {
      cutRanges.push({ start: p.start, end: p.end });
    } else if (p.type === 'keep_range') {
      keepRanges.push({ start: p.start, end: p.end });
    } else if (p.type === 'add_text') {
      textActions.push(p);
    } else if (p.type === 'set_transition') {
      transitionActions.push(p);
    } else if (p.type === 'set_volume') {
      volumeActions.push(p);
    } else if (p.type === 'set_captions') {
      captionBatches.push(p);
    }
  }

  // Convert union of keepRanges into complement removal intervals
  if (keepRanges.length > 0 && originalDuration > 0) {
    const mergedKeeps = mergeTimeRanges(keepRanges, 0.05);
    let cursor = 0;
    for (const k of mergedKeeps) {
      if (k.start - cursor >= 0.05) {
        cutRanges.push({ start: cursor, end: k.start });
      }
      cursor = Math.max(cursor, k.end);
    }
    if (originalDuration - cursor >= 0.05) {
      cutRanges.push({ start: cursor, end: originalDuration });
    }
  }

  const mergedRemovals = mergeTimeRanges(cutRanges, 0.02).filter((r) => r.end - r.start >= 0.1);
  const removalsDesc = [...mergedRemovals].sort((a, b) => b.start - a.start);

  const actions: ProjectAction[] = [{ type: 'BEGIN_EDIT_TRANSACTION' }];
  let simState = projectReducer(editorState, { type: 'BEGIN_EDIT_TRANSACTION' });

  const emit = (action: ProjectAction) => {
    actions.push(action);
    simState = projectReducer(simState, action);
  };

  // Track original clip index through splits so set_volume can still map accurately
  const clipOriginIndex = new Map<string, number>();
  initialVideoClips.forEach((c, idx) => {
    clipOriginIndex.set(c.id, idx);
  });

  // Apply cuts right-to-left using ONLY existing reducer actions (DELETE_CLIP, RESIZE_CLIP, ADD_CLIP, UPDATE_CLIP_PROPS)
  for (const removal of removalsDesc) {
    const currentVideoClips = (
      simState.history.present.tracks.find((t) => t.kind === 'video')?.clips ?? []
    ).filter((c): c is VideoClip => c.type === 'video');

    // Iterate clips right-to-left so earlier clip coordinates stay unchanged within this removal pass
    for (let idx = currentVideoClips.length - 1; idx >= 0; idx--) {
      const clip = currentVideoClips[idx];
      const clipEnd = clip.start + clip.duration;
      const oStart = Math.max(clip.start, removal.start);
      const oEnd = Math.min(clipEnd, removal.end);
      if (oEnd - oStart < 0.05) continue;

      const latestClips = (
        simState.history.present.tracks.find((t) => t.kind === 'video')?.clips ?? []
      ).filter((c): c is VideoClip => c.type === 'video');

      const coversLeft = oStart <= clip.start + 0.05;
      const coversRight = oEnd >= clipEnd - 0.05;

      if (coversLeft && coversRight) {
        if (latestClips.length <= 1) {
          // Never delete the final remaining clip completely; leave minimum 0.2 s
          if (clip.duration > MIN_CLIP_DURATION_SECONDS + 0.02) {
            emit({
              type: 'RESIZE_CLIP',
              clipId: clip.id,
              edge: 'right',
              time: clip.start + MIN_CLIP_DURATION_SECONDS,
            });
          }
          continue;
        }
        emit({ type: 'DELETE_CLIP', clipId: clip.id });
      } else if (coversLeft) {
        if (clipEnd - oEnd < MIN_CLIP_DURATION_SECONDS) {
          if (latestClips.length > 1) {
            emit({ type: 'DELETE_CLIP', clipId: clip.id });
          } else if (clip.duration > MIN_CLIP_DURATION_SECONDS + 0.02) {
            emit({
              type: 'RESIZE_CLIP',
              clipId: clip.id,
              edge: 'right',
              time: clip.start + MIN_CLIP_DURATION_SECONDS,
            });
          }
          continue;
        }
        emit({ type: 'RESIZE_CLIP', clipId: clip.id, edge: 'left', time: oEnd });
      } else if (coversRight) {
        if (oStart - clip.start < MIN_CLIP_DURATION_SECONDS) {
          if (latestClips.length > 1) {
            emit({ type: 'DELETE_CLIP', clipId: clip.id });
          }
          continue;
        }
        emit({ type: 'RESIZE_CLIP', clipId: clip.id, edge: 'right', time: oStart });
      } else {
        // Middle cut: split conceptually by resizing left half and inserting pre-ID'd right half
        if (
          latestClips.length >= MAX_VIDEO_TRACK_CLIPS ||
          oStart - clip.start < MIN_CLIP_DURATION_SECONDS ||
          clipEnd - oEnd < MIN_CLIP_DURATION_SECONDS
        ) {
          continue;
        }

        const originIdx = clipOriginIndex.get(clip.id);
        const origTransition = clip.transitionOut;
        emit({ type: 'RESIZE_CLIP', clipId: clip.id, edge: 'right', time: oStart });
        if (origTransition) {
          emit({
            type: 'UPDATE_CLIP_PROPS',
            clipId: clip.id,
            patch: { transitionOut: undefined },
          });
        }

        const rightId = nextProjectId('vid');
        if (originIdx !== undefined) {
          clipOriginIndex.set(rightId, originIdx);
        }

        const rightStartInProject = oStart;
        const rightClip: VideoClip = {
          ...clip,
          id: rightId,
          start: rightStartInProject,
          duration: clipEnd - oEnd,
          sourceOffset: clip.sourceOffset + (oEnd - clip.start) * clip.speed,
          fadeInSeconds: 0,
          transitionOut: origTransition,
        };

        const postResizeClips = (
          simState.history.present.tracks.find((t) => t.kind === 'video')?.clips ?? []
        ).filter((c): c is VideoClip => c.type === 'video');
        const leftIdx = postResizeClips.findIndex((c) => c.id === clip.id);
        emit({
          type: 'ADD_CLIP',
          clip: rightClip,
          insertIndex: leftIdx >= 0 ? leftIdx + 1 : postResizeClips.length,
        });
      }
    }
  }

  const postCutClips = (
    simState.history.present.tracks.find((t) => t.kind === 'video')?.clips ?? []
  ).filter((c): c is VideoClip => c.type === 'video');

  // Apply volume updates via UPDATE_CLIP_PROPS
  for (const vol of volumeActions) {
    for (const vc of postCutClips) {
      if (vol.clipIndex !== undefined && clipOriginIndex.get(vc.id) !== vol.clipIndex) {
        continue;
      }
      emit({
        type: 'UPDATE_CLIP_PROPS',
        clipId: vc.id,
        patch: {
          volumePercent: vol.volumePercent,
          ...(vol.muted !== undefined ? { muted: vol.muted } : {}),
        },
      });
    }
  }

  // Apply transitions via SET_VIDEO_TRANSITION
  for (const tr of transitionActions) {
    const latestClips = (
      simState.history.present.tracks.find((t) => t.kind === 'video')?.clips ?? []
    ).filter((c): c is VideoClip => c.type === 'video');
    if (latestClips.length < 2) continue;
    const clampedIdx = Math.max(0, Math.min(latestClips.length - 2, tr.clipIndex));
    const targetClip = latestClips[clampedIdx];
    emit({
      type: 'SET_VIDEO_TRANSITION',
      clipId: targetClip.id,
      transition:
        tr.transitionType === 'none'
          ? undefined
          : { type: tr.transitionType, duration: tr.duration },
    });
  }

  const postCutDuration = Math.max(
    MIN_CLIP_DURATION_SECONDS,
    getProjectDuration(simState.history.present)
  );

  // Apply text overlays via ADD_CLIP (existing TextClip path)
  for (const txt of textActions) {
    const origDur = Math.max(MIN_CLIP_DURATION_SECONDS, txt.end - txt.start);
    const mappedStart =
      mergedRemovals.length > 0
        ? mapOriginalTimeAfterRemovals(txt.start, mergedRemovals, postCutDuration)
        : Math.min(txt.start, Math.max(0, postCutDuration - MIN_CLIP_DURATION_SECONDS));
    const safeStart = Math.max(
      0,
      Math.min(Math.max(0, postCutDuration - MIN_CLIP_DURATION_SECONDS), mappedStart)
    );
    const mappedEnd =
      mergedRemovals.length > 0
        ? mapOriginalTimeAfterRemovals(txt.end, mergedRemovals, postCutDuration)
        : Math.min(postCutDuration, txt.end);
    const safeDuration = Math.min(
      Math.max(MIN_CLIP_DURATION_SECONDS, postCutDuration - safeStart),
      Math.max(MIN_CLIP_DURATION_SECONDS, mappedEnd - safeStart > MIN_CLIP_DURATION_SECONDS ? mappedEnd - safeStart : origDur)
    );

    const sanitizedText = sanitizeAiDirectorTextOverlay(txt.text);
    if (!sanitizedText) continue;

    const textClip: TextClip = {
      id: nextProjectId('txt'),
      type: 'text',
      name: sanitizedText.slice(0, 24) || 'Title',
      start: Number(safeStart.toFixed(3)),
      duration: Number(safeDuration.toFixed(3)),
      sourceOffset: 0,
      text: sanitizedText,
      size: 'large',
      color: 'white',
      backgroundBox: true,
      align: 'center',
      xPercent: 50,
      yPercent: 50,
    };
    emit({ type: 'ADD_CLIP', clip: textClip });
  }

  // Apply auto captions batch if present via SET_CAPTION_CLIPS
  for (const batch of captionBatches) {
    emit({
      type: 'SET_CAPTION_CLIPS',
      captions: batch.captions,
      timelineOffset: batch.timelineOffset,
    });
  }

  emit({ type: 'COMMIT_EDIT_TRANSACTION' });
  emit({ type: 'SET_PLAYHEAD', time: 0 });
  return actions;
}

export function buildTimelineSummaryForPrompt(params: {
  project: ProjectState;
  videoClips: VideoClip[];
  transcript: CaptionSegment[];
  silences: AiDirectorTimeRange[];
  scenes: number[];
  userRequest: string;
}): string {
  const { project, videoClips, transcript, silences, scenes, userRequest } = params;
  const totalDuration = getProjectDuration(project);
  const effectsCount = project.tracks
    .filter((t) => t.kind === 'effects')
    .reduce((sum, t) => sum + t.clips.length, 0);
  const textCount = project.tracks
    .filter((t) => t.kind === 'text')
    .reduce((sum, t) => sum + t.clips.length, 0);
  const audioCount = project.tracks
    .filter((t) => t.kind === 'audio')
    .reduce((sum, t) => sum + t.clips.length, 0);

  const clipLines = videoClips.map((c, idx) => ({
    clipIndex: idx,
    name: c.name.slice(0, 60),
    start: Number(c.start.toFixed(2)),
    end: Number((c.start + c.duration).toFixed(2)),
    duration: Number(c.duration.toFixed(2)),
    volumePercent: c.volumePercent,
    muted: c.muted,
    transitionOut: c.transitionOut?.type ?? 'none',
  }));

  const transcriptRows = transcript.slice(0, 250).map((seg) => ({
    start: Number(seg.start.toFixed(2)),
    end: Number(seg.end.toFixed(2)),
    text: seg.text,
  }));

  const payload = {
    totalDurationSeconds: Number(totalDuration.toFixed(2)),
    timelineSummary: {
      videoClipCount: videoClips.length,
      textOverlays: textCount,
      effectsClips: effectsCount,
      extraAudioClips: audioCount,
    },
    clips: clipLines,
    detectedSilences: silences.slice(0, 100),
    detectedSceneChanges: scenes.slice(0, 100),
    transcript: transcriptRows,
    userRequest: userRequest.trim().slice(0, 500),
  };

  return JSON.stringify(payload);
}

/**
 * Calls Gemini with structured timeline/transcript/silence/scene context (plus optional 360p proxy video).
 * Retries once if the model returns invalid JSON. Never logs the API key or transcript.
 */
export async function requestAiDirectorPlanWithGemini(params: {
  apiKey: string;
  project: ProjectState;
  videoClips: VideoClip[];
  transcript: CaptionSegment[];
  silences: AiDirectorTimeRange[];
  scenes: number[];
  userRequest: string;
  proxyVideoBytes?: Uint8Array | null;
  signal?: AbortSignal;
}): Promise<ValidatedAiDirectorPlan> {
  const {
    apiKey,
    project,
    videoClips,
    transcript,
    silences,
    scenes,
    userRequest,
    proxyVideoBytes,
    signal,
  } = params;

  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    throw new Error('Please add your Gemini API key in Settings to use AI Director.');
  }
  if (signal?.aborted) {
    throw new DOMException('AI Director cancelled.', 'AbortError');
  }

  const totalDuration = getProjectDuration(project);
  const boundaries = collectSnapBoundaries({ silences, scenes });

  const systemPrompt = [
    'You are an AI video editing director inside Maya Video Studio.',
    'Given the video clip durations, timeline summary, transcript with timestamps, detected silences, and scene changes, produce a concise timeline edit plan matching the user request.',
    'Return ONLY a valid JSON object with the exact shape: { "summary": string, "actions": [...] }.',
    'Allowed action types (ONLY use these 5):',
    '1. { "type": "keep_range", "start": number, "end": number } (use for highlights/best sections; multiple keep_range actions keep those parts and cut everything else)',
    '2. { "type": "cut_range", "start": number, "end": number } (remove a bad take, filler words, mistake, or dead air)',
    '3. { "type": "add_text", "text": string, "start": number, "end": number } (max 120 chars)',
    `4. { "type": "set_transition", "clipIndex": number, "transitionType": "none"|"fade"|"dissolve"|"wipe-left"|"wipe-right"|"slide-left"|"slide-right", "duration": number } (between clipIndex and clipIndex+1, duration 0.2-2.0s)`,
    '5. { "type": "set_volume", "clipIndex": number (optional), "volumePercent": number (0-200), "muted": boolean (optional) }',
    `All timestamps must be within [0, ${totalDuration.toFixed(2)}]. Keep actions <= 100.`,
    'Do not output markdown, explanations outside JSON, or unknown action types.',
  ].join('\n');

  const contextJson = buildTimelineSummaryForPrompt({
    project,
    videoClips,
    transcript,
    silences,
    scenes,
    userRequest,
  });

  const parts: Array<
    | { text: string }
    | { inlineData: { mimeType: string; data: string } }
  > = [];

  if (proxyVideoBytes && proxyVideoBytes.byteLength > 0) {
    // Convert Uint8Array safely in chunks
    const chunkSize = 0x8000;
    let binary = '';
    for (let i = 0; i < proxyVideoBytes.length; i += chunkSize) {
      binary += String.fromCharCode(...proxyVideoBytes.subarray(i, i + chunkSize));
    }
    parts.push({
      inlineData: {
        mimeType: 'video/mp4',
        data: btoa(binary),
      },
    });
  }

  parts.push({ text: `${systemPrompt}\n\nTIMELINE CONTEXT JSON:\n${contextJson}` });

  const callGemini = async (extraInstruction?: string): Promise<string> => {
    const ai = new GoogleGenAI({ apiKey: trimmedKey });
    const reqParts = extraInstruction
      ? [...parts, { text: extraInstruction }]
      : parts;
    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: { parts: reqParts },
      config: {
        abortSignal: signal,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            summary: { type: Type.STRING },
            actions: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  type: { type: Type.STRING },
                  start: { type: Type.NUMBER },
                  end: { type: Type.NUMBER },
                  text: { type: Type.STRING },
                  clipIndex: { type: Type.NUMBER },
                  transitionType: { type: Type.STRING },
                  duration: { type: Type.NUMBER },
                  volumePercent: { type: Type.NUMBER },
                  muted: { type: Type.BOOLEAN },
                },
                required: ['type'],
              },
            },
          },
          required: ['summary', 'actions'],
        },
      },
    });
    if (signal?.aborted) {
      throw new DOMException('AI Director cancelled.', 'AbortError');
    }
    return response.text ?? '';
  };

  try {
    const firstRaw = await callGemini();
    const firstResult = validateAiDirectorModelJson(firstRaw, {
      totalDuration,
      clipCount: videoClips.length,
      boundaries,
    });
    if (firstResult.ok) {
      return firstResult.plan;
    }

    if (firstResult.isInvalidJson) {
      const retryRaw = await callGemini(
        'Your previous reply was not valid JSON matching { "summary": string, "actions": [...] }. Return ONLY valid JSON with no markdown or commentary.'
      );
      const retryResult = validateAiDirectorModelJson(retryRaw, {
        totalDuration,
        clipCount: videoClips.length,
        boundaries,
      });
      if (retryResult.ok) {
        return retryResult.plan;
      }
      throw new Error(retryResult.error);
    }

    throw new Error(firstResult.error);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    // Preserve crisp validator errors if already formatted cleanly
    if (
      msg.includes('Unknown action type') ||
      msg.includes('Gemini did not return valid JSON') ||
      msg.includes('Edit plan response must')
    ) {
      throw err instanceof Error ? err : new Error(msg);
    }
    const friendly = toFriendlyGeminiError(err, trimmedKey);
    if (friendly.message.startsWith('Caption generation failed:')) {
      throw new Error(friendly.message.replace(/^Caption generation failed:/, 'AI Director failed:'));
    }
    throw friendly;
  }
}
