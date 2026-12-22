import { Monitor } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { ExportDialog } from './components/ExportDialog';
import { ImportEditPlanDialog } from './components/ImportEditPlanDialog';
import { InspectorPanel } from './components/InspectorPanel';
import {
  LeftMediaPanel,
  type LeftPanelTab,
  type TextPresetOption,
} from './components/LeftMediaPanel';
import { PreviewCanvas } from './components/PreviewCanvas';
import { SettingsDialog } from './components/SettingsDialog';
import { Timeline } from './components/Timeline';
import { TopBar } from './components/TopBar';
import {
  analyzeClipSilencesAndScenesWithFfmpeg,
  buildAiDirectorApplyActions,
  buildClipAnalysisCacheKey,
  buildSilenceRemovalPlan,
  canRedo,
  canUndo,
  captionsToSrt,
  captureVideoThumbnail,
  clearCachedFfmpegCore,
  createEffectClip,
  createExportOutputFingerprint,
  createInitialEditorState,
  createVideoClipFromMeta,
  DEFAULT_IMAGE_CLIP_DURATION,
  DEFAULT_TEXT_CLIP_DURATION,
  doesRequestNeedVisualUnderstanding,
  extractAudioFromTrimmedRange,
  extractLowQualityVideoProxyForAi,
  findClipInProject,
  generateCaptionsWithGemini,
  getEffectiveTransitionDuration,
  getProjectDuration,
  getStoredGeminiApiKey,
  getVideoTrackInsertIndexAtTime,
  hasTimelineContent,
  isSingleSimpleVideoClipProject,
  mapAnalysisToTimeline,
  nextProjectId,
  prepareAndVerifyEditPlanImport,
  probeAudioAssetMeta,
  probeImageDimensions,
  projectReducer,
  projectToCaptions,
  redactApiKey,
  removeStoredGeminiApiKey,
  renderProjectExport,
  requestAiDirectorPlanWithGemini,
  setStoredGeminiApiKey,
  shouldInvalidateExportResult,
  validateAudioFile,
  validateImageFile,
  validateProjectForExport,
  validateTotalVideoSize,
  validateVideoClipLimit,
  validateVideoFile,
  type AiDirectorPresetId,
  type AiDirectorProgressStep,
  type AudioClip,
  type CaptionLanguageCode,
  type CaptionSegment,
  type ClipAnalysisResult,
  type ClipPropsPatch,
  type ExportMode,
  type ExportSettings,
  type ImageClip,
  type MediaAsset,
  type RenderProgress,
  type RenderResult,
  type TextAnimationType,
  type TextClip,
  type ValidatedAiDirectorPlan,
  type ValidatedEditPlan,
  type VideoClip,
  type VideoEffectType,
  type VideoTransition,
} from './lib/editor';

function classifyDroppedFile(file: File): 'video' | 'audio' | 'image' {
  const lower = file.name.toLowerCase();
  if (
    lower.endsWith('.mp3') ||
    lower.endsWith('.wav') ||
    lower.endsWith('.m4a') ||
    file.type.startsWith('audio/')
  ) {
    return 'audio';
  }
  if (
    lower.endsWith('.png') ||
    lower.endsWith('.jpg') ||
    lower.endsWith('.jpeg') ||
    file.type.startsWith('image/')
  ) {
    return 'image';
  }
  return 'video';
}

export default function App() {
  const [editorState, dispatch] = useReducer(
    projectReducer,
    undefined,
    () => createInitialEditorState()
  );

  const project = editorState.history.present;
  const { selectedClipId, playhead, zoomPxPerSec, snapEnabled } = editorState;

  const [assetsMap, setAssetsMap] = useState<Map<string, MediaAsset>>(() => new Map());
  const assetsRef = useRef<Map<string, MediaAsset>>(assetsMap);
  assetsRef.current = assetsMap;

  const projectRef = useRef(project);
  projectRef.current = project;

  const playheadRef = useRef(playhead);
  playheadRef.current = playhead;

  const [leftTab, setLeftTab] = useState<LeftPanelTab>('media');
  const [selectedTransitionClipId, setSelectedTransitionClipId] = useState<string | null>(null);
  const [isLoadingMedia, setIsLoadingMedia] = useState(false);
  const [mediaError, setMediaError] = useState<string | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isPreviewMuted, setIsPreviewMuted] = useState(false);

  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isImportPlanOpen, setIsImportPlanOpen] = useState(false);
  const [storedApiKey, setStoredApiKey] = useState<string | null>(() =>
    getStoredGeminiApiKey()
  );

  const [captionLanguage, setCaptionLanguage] = useState<CaptionLanguageCode>('auto');
  const [isGeneratingCaptions, setIsGeneratingCaptions] = useState(false);
  const [captionStatus, setCaptionStatus] = useState<string | null>(null);
  const [captionError, setCaptionError] = useState<string | null>(null);
  const captionAbortRef = useRef<AbortController | null>(null);

  const [aiDirectorPrompt, setAiDirectorPrompt] = useState('');
  const [isRunningAiDirector, setIsRunningAiDirector] = useState(false);
  const [aiDirectorStep, setAiDirectorStep] = useState<AiDirectorProgressStep>('idle');
  const [aiDirectorStatus, setAiDirectorStatus] = useState<string | null>(null);
  const [aiDirectorError, setAiDirectorError] = useState<string | null>(null);
  const [aiDirectorPlan, setAiDirectorPlan] = useState<ValidatedAiDirectorPlan | null>(null);
  const [aiDirectorPendingVisualPrompt, setAiDirectorPendingVisualPrompt] = useState<string | null>(
    null
  );
  const aiDirectorAbortRef = useRef<AbortController | null>(null);
  const analysisCacheRef = useRef<Map<string, ClipAnalysisResult>>(new Map());
  const transcriptCacheRef = useRef<Map<string, CaptionSegment[]>>(new Map());

  const [isExportOpen, setIsExportOpen] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [renderProgress, setRenderProgress] = useState<RenderProgress | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportResult, setExportResult] = useState<RenderResult | null>(null);
  const [exportResultUrl, setExportResultUrl] = useState<string | null>(null);
  const [exportedFingerprint, setExportedFingerprint] = useState<string | null>(null);
  const [isExportResultStale, setIsExportResultStale] = useState(false);
  const exportResultUrlRef = useRef<string | null>(null);
  exportResultUrlRef.current = exportResultUrl;
  const exportAbortRef = useRef<AbortController | null>(null);

  const isBusy = isExporting || isGeneratingCaptions || isRunningAiDirector;

  // Revoke all created object URLs on unmount
  useEffect(() => {
    return () => {
      for (const asset of assetsRef.current.values()) {
        URL.revokeObjectURL(asset.objectUrl);
      }
      if (exportResultUrlRef.current) {
        URL.revokeObjectURL(exportResultUrlRef.current);
        exportResultUrlRef.current = null;
      }
    };
  }, []);

  const assetList = useMemo(() => Array.from(assetsMap.values()), [assetsMap]);

  const totalVideoBytes = useMemo(() => {
    let sum = 0;
    for (const asset of assetsMap.values()) {
      if (asset.kind === 'video') sum += asset.size;
    }
    return sum;
  }, [assetsMap]);

  const videoTrack = useMemo(
    () => project.tracks.find((t) => t.kind === 'video') ?? null,
    [project.tracks]
  );

  const videoClips = useMemo<VideoClip[]>(
    () => (videoTrack ? videoTrack.clips.filter((c): c is VideoClip => c.type === 'video') : []),
    [videoTrack]
  );

  const firstVideoAsset = useMemo(() => {
    const firstClip = videoClips[0];
    if (firstClip) {
      const fromClip = assetsMap.get(firstClip.assetId);
      if (fromClip && fromClip.kind === 'video') return fromClip;
    }
    for (const asset of assetsMap.values()) {
      if (asset.kind === 'video') return asset;
    }
    return null;
  }, [assetsMap, videoClips]);

  const selectedEntry = useMemo(
    () => findClipInProject(project, selectedClipId),
    [project, selectedClipId]
  );
  const selectedClip = selectedEntry?.clip ?? null;

  const selectedTransition = useMemo(() => {
    if (!selectedTransitionClipId) return null;
    const idx = videoClips.findIndex((c) => c.id === selectedTransitionClipId);
    if (idx < 0 || idx >= videoClips.length - 1) return null;
    const clip = videoClips[idx];
    const nextClip = videoClips[idx + 1];
    return {
      clip,
      nextClip,
      effectiveDuration: getEffectiveTransitionDuration(clip, nextClip),
    };
  }, [selectedTransitionClipId, videoClips]);

  const projectDuration = useMemo(() => getProjectDuration(project), [project]);
  const projectValidation = useMemo(
    () => validateProjectForExport(project, assetsMap),
    [project, assetsMap]
  );
  const requiresReencode = useMemo(
    () => !isSingleSimpleVideoClipProject(project),
    [project]
  );
  const captionSegments = useMemo(() => projectToCaptions(project), [project]);

  const maxSourceDuration = useMemo(() => {
    let maxDur = 0;
    for (const asset of assetsMap.values()) {
      if (asset.kind === 'video' && asset.duration > maxDur) {
        maxDur = asset.duration;
      }
    }
    return maxDur;
  }, [assetsMap]);

  const clearExportResult = useCallback((markStale = false) => {
    if (exportResultUrlRef.current) {
      URL.revokeObjectURL(exportResultUrlRef.current);
      exportResultUrlRef.current = null;
    }
    setExportResult(null);
    setExportResultUrl(null);
    setExportedFingerprint(null);
    setIsExportResultStale(markStale);
  }, []);

  // Immediately invalidate stale export results whenever anything affecting output changes
  useEffect(() => {
    if (
      shouldInvalidateExportResult({
        hasResult: Boolean(exportResult || exportResultUrl),
        isExporting,
        exportedFingerprint,
        currentProject: project,
      })
    ) {
      clearExportResult(true);
    }
  }, [clearExportResult, exportResult, exportResultUrl, exportedFingerprint, isExporting, project]);

  const existingClipCount = useMemo(
    () => project.tracks.reduce((sum, t) => sum + t.clips.length, 0),
    [project.tracks]
  );
  const hasExistingTimeline = useMemo(() => hasTimelineContent(editorState), [editorState]);

  const handleOpenExport = useCallback(() => {
    if (
      shouldInvalidateExportResult({
        hasResult: Boolean(exportResult || exportResultUrl),
        isExporting,
        exportedFingerprint,
        currentProject: projectRef.current,
      })
    ) {
      clearExportResult(true);
    }
    setIsExportOpen(true);
  }, [clearExportResult, exportResult, exportResultUrl, exportedFingerprint, isExporting]);

  const handleApplyEditPlan = useCallback(
    (
      plan: ValidatedEditPlan,
      replaceExisting: boolean
    ): { ok: true; captionsNotice: string | null } | { ok: false; error: string } => {
      const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
      try {
        const { actions } = prepareAndVerifyEditPlanImport({
          editorState,
          plan,
          assets: assetsRef.current,
          replaceExisting,
        });
        for (const action of actions) {
          dispatch(action);
        }
        setSelectedTransitionClipId(null);
        setIsPlaying(false);
        setExportError(null);
        const endedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const elapsedMs = Math.max(0, Math.round(endedAt - startedAt));
        console.info(
          `[EditPlan] Loaded ${plan.clips.length} clips, ${plan.texts.length} texts in ${elapsedMs}ms`
        );
        return { ok: true, captionsNotice: plan.captionsNotice };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Could not apply edit plan.',
        };
      }
    },
    [editorState]
  );

  const handleImportVideos = useCallback(
    async (files: File[]) => {
      if (isBusy || isLoadingMedia || files.length === 0) return;
      setIsLoadingMedia(true);
      setMediaError(null);
      setExportError(null);
      setCaptionError(null);
      clearExportResult();

      let runningVideoBytes = 0;
      for (const a of assetsRef.current.values()) {
        if (a.kind === 'video') runningVideoBytes += a.size;
      }

      const existingVideoTrackClips =
        projectRef.current.tracks.find((t) => t.kind === 'video')?.clips.length ?? 0;
      const shouldAutoAddToEmptyTimeline = existingVideoTrackClips === 0;
      let addedToTimelineCount = 0;
      const errors: string[] = [];

      for (const file of files) {
        const sizeBudgetCheck = validateTotalVideoSize(runningVideoBytes, file.size);
        if (!sizeBudgetCheck.ok) {
          errors.push(sizeBudgetCheck.error);
          continue;
        }

        const validation = await validateVideoFile(file);
        if (!validation.ok) {
          errors.push(`${file.name}: ${validation.error}`);
          continue;
        }

        const meta = validation.value;
        const postBudget = validateTotalVideoSize(runningVideoBytes, meta.size);
        if (!postBudget.ok) {
          errors.push(postBudget.error);
          continue;
        }

        const thumbnailUrl = await captureVideoThumbnail(file);
        const assetId = nextProjectId('asset_vid');
        const objectUrl = URL.createObjectURL(file);
        const nextAsset: MediaAsset = {
          id: assetId,
          kind: 'video',
          name: meta.name,
          size: meta.size,
          extension: meta.extension,
          file,
          objectUrl,
          thumbnailUrl,
          duration: meta.duration,
          width: meta.width,
          height: meta.height,
        };

        runningVideoBytes += meta.size;
        setAssetsMap((prev) => {
          const next = new Map(prev);
          next.set(assetId, nextAsset);
          return next;
        });

        // If the Video track started empty, place initial videos onto the timeline automatically
        if (shouldAutoAddToEmptyTimeline) {
          const limitCheck = validateVideoClipLimit(
            existingVideoTrackClips + addedToTimelineCount,
            1
          );
          if (!limitCheck.ok) {
            errors.push(`${file.name} added to library (${limitCheck.error})`);
          } else {
            const clip = createVideoClipFromMeta(meta, assetId, 0);
            dispatch({ type: 'ADD_CLIP', clip });
            addedToTimelineCount += 1;
          }
        }
      }

      if (errors.length > 0) {
        setMediaError(errors[0]);
      }
      setIsLoadingMedia(false);
    },
    [clearExportResult, isBusy, isLoadingMedia]
  );

  const handleImportAudios = useCallback(
    async (files: File[]) => {
      if (isBusy || isLoadingMedia || files.length === 0) return;
      setIsLoadingMedia(true);
      setMediaError(null);
      const errors: string[] = [];

      for (const file of files) {
        const validation = await validateAudioFile(file);
        if (!validation.ok) {
          errors.push(`${file.name}: ${validation.error}`);
          continue;
        }

        try {
          const { duration, waveform } = await probeAudioAssetMeta(file);
          const assetId = nextProjectId('asset_aud');
          const objectUrl = URL.createObjectURL(file);
          const asset: MediaAsset = {
            id: assetId,
            kind: 'audio',
            name: file.name,
            size: file.size,
            file,
            objectUrl,
            format: validation.value,
            duration,
            waveform,
          };
          setAssetsMap((prev) => {
            const next = new Map(prev);
            next.set(assetId, asset);
            return next;
          });

          const clip: AudioClip = {
            id: nextProjectId('aud'),
            type: 'audio',
            assetId,
            name: file.name,
            format: validation.value,
            start: playheadRef.current,
            duration: Math.max(0.5, duration),
            sourceOffset: 0,
            sourceDuration: duration,
            volumePercent: 100,
            muted: false,
            loop: false,
            fadeInSeconds: 0,
            fadeOutSeconds: 0,
          };
          dispatch({ type: 'ADD_CLIP', clip });
        } catch (err) {
          errors.push(
            err instanceof Error ? err.message : `Could not decode audio file "${file.name}".`
          );
        }
      }

      if (errors.length > 0) {
        setMediaError(errors[0]);
      }
      setIsLoadingMedia(false);
    },
    [isBusy, isLoadingMedia]
  );

  const handleImportImages = useCallback(
    async (files: File[]) => {
      if (isBusy || isLoadingMedia || files.length === 0) return;
      setIsLoadingMedia(true);
      setMediaError(null);
      const errors: string[] = [];

      for (const file of files) {
        const validation = await validateImageFile(file);
        if (!validation.ok) {
          errors.push(`${file.name}: ${validation.error}`);
          continue;
        }

        try {
          const { width, height } = await probeImageDimensions(file);
          const assetId = nextProjectId('asset_img');
          const objectUrl = URL.createObjectURL(file);
          const asset: MediaAsset = {
            id: assetId,
            kind: 'image',
            name: file.name,
            size: file.size,
            file,
            objectUrl,
            format: validation.value,
            width,
            height,
          };
          setAssetsMap((prev) => {
            const next = new Map(prev);
            next.set(assetId, asset);
            return next;
          });

          const clip: ImageClip = {
            id: nextProjectId('img'),
            type: 'image',
            assetId,
            name: file.name,
            format: validation.value,
            start: playheadRef.current,
            duration: DEFAULT_IMAGE_CLIP_DURATION,
            sourceOffset: 0,
            xPercent: 85,
            yPercent: 15,
            sizePercent: 18,
            opacityPercent: 100,
          };
          dispatch({ type: 'ADD_CLIP', clip });
        } catch (err) {
          errors.push(
            err instanceof Error ? err.message : `Could not decode image file "${file.name}".`
          );
        }
      }

      if (errors.length > 0) {
        setMediaError(errors[0]);
      }
      setIsLoadingMedia(false);
    },
    [isBusy, isLoadingMedia]
  );

  const handleImportFiles = useCallback(
    async (files: File[]) => {
      if (isBusy || isLoadingMedia || files.length === 0) return;
      const videos: File[] = [];
      const audios: File[] = [];
      const images: File[] = [];
      for (const f of files) {
        const kind = classifyDroppedFile(f);
        if (kind === 'audio') audios.push(f);
        else if (kind === 'image') images.push(f);
        else videos.push(f);
      }
      if (videos.length > 0) await handleImportVideos(videos);
      if (audios.length > 0) await handleImportAudios(audios);
      if (images.length > 0) await handleImportImages(images);
    },
    [handleImportAudios, handleImportImages, handleImportVideos, isBusy, isLoadingMedia]
  );

  const handleRemoveAsset = useCallback(
    (assetId: string) => {
      if (isBusy) return;
      const target = assetsRef.current.get(assetId);
      if (!target) return;

      URL.revokeObjectURL(target.objectUrl);
      for (const key of Array.from(analysisCacheRef.current.keys())) {
        if (key.startsWith(`${assetId}:`)) {
          analysisCacheRef.current.delete(key);
        }
      }
      for (const key of Array.from(transcriptCacheRef.current.keys())) {
        if (key.startsWith(`${assetId}:`)) {
          transcriptCacheRef.current.delete(key);
        }
      }
      setAssetsMap((prev) => {
        const next = new Map(prev);
        next.delete(assetId);
        return next;
      });
      dispatch({ type: 'REMOVE_ASSET_CLIPS', assetId });
    },
    [isBusy]
  );

  const createClipForAsset = useCallback((asset: MediaAsset, start: number) => {
    if (asset.kind === 'video') {
      return createVideoClipFromMeta(
        {
          name: asset.name,
          size: asset.size,
          mimeType: asset.file.type || 'video/mp4',
          extension: asset.extension,
          duration: asset.duration,
          width: asset.width,
          height: asset.height,
        },
        asset.id,
        start
      );
    }

    if (asset.kind === 'audio') {
      const clip: AudioClip = {
        id: nextProjectId('aud'),
        type: 'audio',
        assetId: asset.id,
        name: asset.name,
        format: asset.format,
        start,
        duration: Math.max(0.5, asset.duration),
        sourceOffset: 0,
        sourceDuration: asset.duration,
        volumePercent: 100,
        muted: false,
        loop: false,
        fadeInSeconds: 0,
        fadeOutSeconds: 0,
      };
      return clip;
    }

    const clip: ImageClip = {
      id: nextProjectId('img'),
      type: 'image',
      assetId: asset.id,
      name: asset.name,
      format: asset.format,
      start,
      duration: DEFAULT_IMAGE_CLIP_DURATION,
      sourceOffset: 0,
      xPercent: 85,
      yPercent: 15,
      sizePercent: 18,
      opacityPercent: 100,
    };
    return clip;
  }, []);

  const handleAddAssetToTimeline = useCallback(
    (asset: MediaAsset) => {
      if (isBusy) return;

      if (asset.kind === 'video') {
        const limitCheck = validateVideoClipLimit(videoClips.length, 1);
        if (!limitCheck.ok) {
          setMediaError(limitCheck.error);
          return;
        }
        setMediaError(null);
        const clip = createClipForAsset(asset, 0);
        dispatch({ type: 'ADD_CLIP', clip });
        return;
      }

      const clip = createClipForAsset(asset, playheadRef.current);
      dispatch({ type: 'ADD_CLIP', clip });
    },
    [createClipForAsset, isBusy, videoClips.length]
  );

  const handleDropAssetOnTimeline = useCallback(
    (assetId: string, dropTime: number, targetTrackId?: string) => {
      if (isBusy) return;
      const asset = assetsRef.current.get(assetId);
      if (!asset) return;

      if (asset.kind === 'video') {
        const limitCheck = validateVideoClipLimit(videoClips.length, 1);
        if (!limitCheck.ok) {
          setMediaError(limitCheck.error);
          return;
        }
        setMediaError(null);
        const insertIndex = getVideoTrackInsertIndexAtTime(videoClips, dropTime);
        const clip = createClipForAsset(asset, dropTime);
        dispatch({ type: 'ADD_CLIP', clip, insertIndex });
        return;
      }

      const clip = createClipForAsset(asset, dropTime);
      dispatch({ type: 'ADD_CLIP', clip, trackId: targetTrackId });
    },
    [createClipForAsset, isBusy, videoClips]
  );

  const handleAddTextClip = useCallback(
    (preset?: TextPresetOption) => {
      if (isBusy) return;
      setSelectedTransitionClipId(null);
      const text = preset?.text ?? 'Sample text';
      const clip: TextClip = {
        id: nextProjectId('txt'),
        type: 'text',
        name: text.slice(0, 24),
        start: playheadRef.current,
        duration: DEFAULT_TEXT_CLIP_DURATION,
        sourceOffset: 0,
        text,
        size: preset?.size ?? 'medium',
        color: preset?.color ?? 'white',
        backgroundBox: preset?.backgroundBox ?? false,
        align: preset?.align ?? 'center',
        xPercent: preset?.xPercent ?? 50,
        yPercent: preset?.yPercent ?? 50,
      };
      dispatch({ type: 'ADD_CLIP', clip });
    },
    [isBusy]
  );

  const handleAddEffectClip = useCallback(
    (effectType: VideoEffectType) => {
      if (isBusy) return;
      setSelectedTransitionClipId(null);
      const clip = createEffectClip({
        id: nextProjectId('efx'),
        effectType,
        start: playheadRef.current,
      });
      dispatch({ type: 'ADD_CLIP', clip });
    },
    [isBusy]
  );

  const handleTogglePlay = useCallback(() => {
    setIsPlaying((prev) => {
      if (!prev && projectDuration > 0 && playheadRef.current >= projectDuration - 0.02) {
        dispatch({ type: 'SET_PLAYHEAD', time: 0 });
      }
      return !prev;
    });
  }, [projectDuration]);

  const handlePlayheadChange = useCallback((time: number) => {
    dispatch({ type: 'SET_PLAYHEAD', time });
  }, []);

  const handleStepFrame = useCallback((deltaSeconds: number) => {
    setIsPlaying(false);
    dispatch({ type: 'STEP_PLAYHEAD', deltaSeconds });
  }, []);

  const handleSelectClip = useCallback((clipId: string | null) => {
    if (clipId !== null) setSelectedTransitionClipId(null);
    dispatch({ type: 'SELECT_CLIP', clipId });
  }, []);

  const handleSelectTransition = useCallback((clipId: string | null) => {
    if (clipId !== null) {
      dispatch({ type: 'SELECT_CLIP', clipId: null });
    }
    setSelectedTransitionClipId(clipId);
  }, []);

  const handleSetVideoTransition = useCallback(
    (clipId: string, transition: VideoTransition | undefined) => {
      dispatch({ type: 'SET_VIDEO_TRANSITION', clipId, transition });
    },
    []
  );

  const handleApplyAnimationToAllCaptions = useCallback(
    (config: {
      animInType: TextAnimationType;
      animInDuration: number;
      animOutType: TextAnimationType;
      animOutDuration: number;
      fadeWithSlide: boolean;
    }) => {
      dispatch({ type: 'APPLY_ANIMATION_TO_ALL_CAPTIONS', ...config });
    },
    []
  );

  const handleBeginDragTransaction = useCallback(() => {
    dispatch({ type: 'BEGIN_EDIT_TRANSACTION' });
  }, []);

  const handleCommitDragTransaction = useCallback(() => {
    dispatch({ type: 'COMMIT_EDIT_TRANSACTION' });
  }, []);

  const handleMoveClip = useCallback(
    (clipId: string, start: number, targetTrackId?: string) => {
      dispatch({ type: 'MOVE_CLIP', clipId, start, targetTrackId });
    },
    []
  );

  const handleResizeClip = useCallback(
    (clipId: string, edge: 'left' | 'right', time: number) => {
      dispatch({ type: 'RESIZE_CLIP', clipId, edge, time });
    },
    []
  );

  const handleUpdateClipProps = useCallback((clipId: string, patch: ClipPropsPatch) => {
    dispatch({ type: 'UPDATE_CLIP_PROPS', clipId, patch });
  }, []);

  const handleDeleteClip = useCallback((clipId: string) => {
    dispatch({ type: 'DELETE_CLIP', clipId });
  }, []);

  const handleSplitAtPlayhead = useCallback(() => {
    dispatch({ type: 'SPLIT_CLIP_AT_PLAYHEAD' });
  }, []);

  const handleDuplicateSelected = useCallback(() => {
    dispatch({ type: 'DUPLICATE_CLIP' });
  }, []);

  const handleDeleteSelected = useCallback(() => {
    if (!selectedClipId) return;
    dispatch({ type: 'DELETE_CLIP', clipId: selectedClipId });
  }, [selectedClipId]);

  const handleSaveApiKey = useCallback((key: string) => {
    setStoredGeminiApiKey(key);
    setStoredApiKey(getStoredGeminiApiKey());
    setCaptionError(null);
  }, []);

  const handleRemoveApiKey = useCallback(() => {
    removeStoredGeminiApiKey();
    setStoredApiKey(null);
  }, []);

  const handleGenerateCaptions = useCallback(async () => {
    const captionClip = videoClips[0];
    const targetAsset = captionClip
      ? assetsMap.get(captionClip.assetId) ?? firstVideoAsset
      : firstVideoAsset;
    if (!targetAsset || targetAsset.kind !== 'video' || isBusy) return;

    const apiKey = getStoredGeminiApiKey();
    if (!apiKey) {
      setIsSettingsOpen(true);
      return;
    }

    const extractStart = captionClip ? captionClip.sourceOffset : 0;
    const extractEnd = captionClip
      ? Math.min(captionClip.sourceDuration, captionClip.sourceOffset + captionClip.duration * captionClip.speed)
      : targetAsset.duration;
    const timelineOffset = captionClip ? captionClip.start : 0;

    const controller = new AbortController();
    captionAbortRef.current = controller;
    setIsGeneratingCaptions(true);
    setCaptionError(null);
    setCaptionStatus('Loading ffmpeg core...');

    try {
      const extracted = await extractAudioFromTrimmedRange({
        file: targetAsset.file,
        start: extractStart,
        end: Math.max(extractStart + 0.5, extractEnd),
        duration: targetAsset.duration,
        signal: controller.signal,
        onProgress: (p) => {
          if (captionAbortRef.current !== controller || controller.signal.aborted) return;
          if (p.phase === 'loading') {
            setCaptionStatus(p.statusText ?? 'Loading ffmpeg core...');
          } else if (p.phase === 'preparing') {
            setCaptionStatus('Reading video audio track...');
          } else if (p.phase === 'processing') {
            setCaptionStatus(`Extracting audio (${Math.round(p.progress * 100)}%)...`);
          }
        },
      });

      setCaptionStatus('Generating captions with Gemini...');
      const generated = await generateCaptionsWithGemini({
        apiKey,
        audioBytes: extracted.bytes,
        mimeType: extracted.mimeType,
        clipDuration: extracted.duration,
        language: captionLanguage,
        signal: controller.signal,
      });

      if (captionAbortRef.current !== controller || controller.signal.aborted) return;

      dispatch({
        type: 'SET_CAPTION_CLIPS',
        captions: generated,
        timelineOffset,
      });

      if (generated.length === 0) {
        setCaptionError('No spoken words were detected in this audio range.');
      }
    } catch (err) {
      if (
        captionAbortRef.current === controller &&
        !(err instanceof DOMException && err.name === 'AbortError')
      ) {
        const rawMsg = err instanceof Error ? err.message : 'Failed to generate captions.';
        setCaptionError(redactApiKey(rawMsg, apiKey));
      }
    } finally {
      if (captionAbortRef.current === controller) {
        captionAbortRef.current = null;
        setIsGeneratingCaptions(false);
        setCaptionStatus(null);
      }
    }
  }, [assetsMap, captionLanguage, firstVideoAsset, isBusy, videoClips]);

  const handleCancelCaptions = useCallback(() => {
    const controller = captionAbortRef.current;
    captionAbortRef.current = null;
    controller?.abort();
    setIsGeneratingCaptions(false);
    setCaptionStatus(null);
  }, []);

  const ensureVideoClipsAnalyzed = useCallback(
    async (
      clips: VideoClip[],
      assets: Map<string, MediaAsset>,
      signal: AbortSignal,
      onStatus: (text: string) => void
    ) => {
      const seenAssetIds = new Set<string>();
      for (const clip of clips) {
        if (seenAssetIds.has(clip.assetId)) continue;
        seenAssetIds.add(clip.assetId);
        const asset = assets.get(clip.assetId);
        if (!asset || asset.kind !== 'video') continue;
        const cacheKey = buildClipAnalysisCacheKey(asset);
        if (analysisCacheRef.current.has(cacheKey)) continue;

        onStatus(`Detecting silences and scene cuts in ${asset.name}...`);
        const detected = await analyzeClipSilencesAndScenesWithFfmpeg({
          file: asset.file,
          duration: asset.duration,
          signal,
          onProgress: (p) => {
            if (p.phase === 'loading' && p.statusText) {
              onStatus(p.statusText);
            }
          },
        });
        analysisCacheRef.current.set(cacheKey, {
          cacheKey,
          assetId: asset.id,
          duration: asset.duration,
          silences: detected.silences,
          scenes: detected.scenes,
          analyzedAt: Date.now(),
        });
      }

      return mapAnalysisToTimeline(clips, analysisCacheRef.current);
    },
    []
  );

  const ensureTimelineTranscript = useCallback(
    async (
      clips: VideoClip[],
      assets: Map<string, MediaAsset>,
      apiKey: string,
      signal: AbortSignal,
      onStatus: (text: string) => void
    ): Promise<CaptionSegment[]> => {
      const existingCaptions = projectToCaptions(projectRef.current);
      if (existingCaptions.length > 0) {
        return existingCaptions;
      }

      const timelineTranscript: CaptionSegment[] = [];
      let segIdx = 0;

      for (const clip of clips) {
        const asset = assets.get(clip.assetId);
        if (!asset || asset.kind !== 'video') continue;
        const speed = clip.speed > 0 ? clip.speed : 1;
        const srcStart = Math.max(0, clip.sourceOffset);
        const srcEnd = Math.min(asset.duration, srcStart + clip.duration * speed);
        if (srcEnd - srcStart < 0.3) continue;

        const cacheKey = `${asset.id}:${srcStart.toFixed(2)}:${srcEnd.toFixed(2)}:${captionLanguage}`;
        let segments = transcriptCacheRef.current.get(cacheKey);

        if (!segments) {
          onStatus(`Extracting audio for transcript (${clip.name})...`);
          try {
            const extracted = await extractAudioFromTrimmedRange({
              file: asset.file,
              start: srcStart,
              end: srcEnd,
              duration: asset.duration,
              signal,
              onProgress: (p) => {
                if (p.phase === 'loading' && p.statusText) {
                  onStatus(p.statusText);
                }
              },
            });
            onStatus(`Transcribing speech (${clip.name})...`);
            segments = await generateCaptionsWithGemini({
              apiKey,
              audioBytes: extracted.bytes,
              mimeType: extracted.mimeType,
              clipDuration: extracted.duration,
              language: captionLanguage,
              signal,
            });
            transcriptCacheRef.current.set(cacheKey, segments);
          } catch (err) {
            if (err instanceof DOMException && err.name === 'AbortError') {
              throw err;
            }
            const msg = err instanceof Error ? err.message.toLowerCase() : '';
            if (msg.includes('does not appear to contain an audio track') || msg.includes('readable audio track')) {
              segments = [];
              transcriptCacheRef.current.set(cacheKey, segments);
            } else {
              throw err;
            }
          }
        }

        for (const s of segments) {
          const tlStart = clip.start + s.start / speed;
          const tlEnd = clip.start + s.end / speed;
          if (tlEnd > tlStart) {
            timelineTranscript.push({
              id: `tr_${segIdx++}`,
              start: Number(tlStart.toFixed(3)),
              end: Number(tlEnd.toFixed(3)),
              text: s.text,
            });
          }
        }
      }

      return timelineTranscript;
    },
    [captionLanguage]
  );

  const executeGeminiDirectorRequest = useCallback(
    async (requestText: string, includeProxy: boolean) => {
      const latestClips = (
        projectRef.current.tracks
          .find((t) => t.kind === 'video')
          ?.clips.filter((c): c is VideoClip => c.type === 'video') ?? []
      );
      if (latestClips.length === 0 || isBusy) return;

      const apiKey = getStoredGeminiApiKey();
      if (!apiKey) {
        setAiDirectorError('Please add your Gemini API key in Settings before running AI Director.');
        setIsSettingsOpen(true);
        return;
      }

      const controller = new AbortController();
      aiDirectorAbortRef.current = controller;
      setIsRunningAiDirector(true);
      setAiDirectorError(null);
      setAiDirectorPlan(null);
      setAiDirectorPendingVisualPrompt(null);
      setAiDirectorStep('analyzing');
      setAiDirectorStatus('Analyzing audio and scene changes...');

      try {
        const analysis = await ensureVideoClipsAnalyzed(
          latestClips,
          assetsRef.current,
          controller.signal,
          (msg) => {
            if (aiDirectorAbortRef.current === controller) setAiDirectorStatus(msg);
          }
        );

        const transcript = await ensureTimelineTranscript(
          latestClips,
          assetsRef.current,
          apiKey,
          controller.signal,
          (msg) => {
            if (aiDirectorAbortRef.current === controller) setAiDirectorStatus(msg);
          }
        );

        let proxyBytes: Uint8Array | null = null;
        if (includeProxy) {
          const firstClip = latestClips[0];
          const firstAsset = firstClip ? assetsRef.current.get(firstClip.assetId) : undefined;
          if (firstAsset && firstAsset.kind === 'video') {
            setAiDirectorStatus('Creating low-quality 360p proxy (< 15 MB)...');
            const proxy = await extractLowQualityVideoProxyForAi({
              file: firstAsset.file,
              start: firstClip.sourceOffset,
              end: Math.min(
                firstAsset.duration,
                firstClip.sourceOffset + firstClip.duration * firstClip.speed
              ),
              duration: firstAsset.duration,
              signal: controller.signal,
            });
            proxyBytes = proxy.bytes;
          }
        }

        if (aiDirectorAbortRef.current !== controller || controller.signal.aborted) return;

        setAiDirectorStep('asking');
        setAiDirectorStatus('Asking Gemini to plan edits...');

        const plan = await requestAiDirectorPlanWithGemini({
          apiKey,
          project: projectRef.current,
          videoClips: latestClips,
          transcript,
          silences: analysis.silences,
          scenes: analysis.scenes,
          userRequest: requestText,
          proxyVideoBytes: proxyBytes,
          signal: controller.signal,
        });

        if (aiDirectorAbortRef.current !== controller || controller.signal.aborted) return;

        setAiDirectorStep('building');
        setAiDirectorStatus('Building checklist...');
        setAiDirectorPlan(plan);
        setAiDirectorStatus(null);
      } catch (err) {
        if (
          aiDirectorAbortRef.current === controller &&
          !(err instanceof DOMException && err.name === 'AbortError')
        ) {
          const rawMsg = err instanceof Error ? err.message : 'AI Director planning failed.';
          setAiDirectorError(redactApiKey(rawMsg, apiKey));
        }
      } finally {
        if (aiDirectorAbortRef.current === controller) {
          aiDirectorAbortRef.current = null;
          setIsRunningAiDirector(false);
          setAiDirectorStep('idle');
        }
      }
    },
    [ensureTimelineTranscript, ensureVideoClipsAnalyzed, isBusy]
  );

  const handleRunAiDirectorPrompt = useCallback(() => {
    const trimmed = aiDirectorPrompt.trim();
    if (!trimmed || isBusy || videoClips.length === 0) return;
    setAiDirectorError(null);
    setAiDirectorPlan(null);

    if (doesRequestNeedVisualUnderstanding(trimmed)) {
      const apiKey = getStoredGeminiApiKey();
      if (!apiKey) {
        setAiDirectorError('Please add your Gemini API key in Settings before running AI Director.');
        setIsSettingsOpen(true);
        return;
      }
      setAiDirectorPendingVisualPrompt(trimmed);
      return;
    }

    void executeGeminiDirectorRequest(trimmed, false);
  }, [aiDirectorPrompt, executeGeminiDirectorRequest, isBusy, videoClips.length]);

  const handleRunAiDirectorPreset = useCallback(
    async (preset: AiDirectorPresetId) => {
      if (isBusy || videoClips.length === 0) return;
      setAiDirectorError(null);
      setAiDirectorPlan(null);
      setAiDirectorPendingVisualPrompt(null);

      // "Remove silences" runs 100% locally via ffmpeg silencedetect with NO Gemini or API key needed
      if (preset === 'remove-silences') {
        const controller = new AbortController();
        aiDirectorAbortRef.current = controller;
        setIsRunningAiDirector(true);
        setAiDirectorStep('analyzing');
        setAiDirectorStatus('Analyzing audio locally for silences...');
        try {
          const analysis = await ensureVideoClipsAnalyzed(
            videoClips,
            assetsRef.current,
            controller.signal,
            (msg) => {
              if (aiDirectorAbortRef.current === controller) setAiDirectorStatus(msg);
            }
          );
          if (aiDirectorAbortRef.current !== controller || controller.signal.aborted) return;
          setAiDirectorStep('building');
          setAiDirectorStatus('Building silence removal plan...');
          const plan = buildSilenceRemovalPlan(videoClips, analysis.silences);
          setAiDirectorPlan(plan);
          setAiDirectorStatus(null);
        } catch (err) {
          if (
            aiDirectorAbortRef.current === controller &&
            !(err instanceof DOMException && err.name === 'AbortError')
          ) {
            setAiDirectorError(err instanceof Error ? err.message : 'Silence analysis failed.');
          }
        } finally {
          if (aiDirectorAbortRef.current === controller) {
            aiDirectorAbortRef.current = null;
            setIsRunningAiDirector(false);
            setAiDirectorStep('idle');
          }
        }
        return;
      }

      if (preset === 'auto-captions') {
        const apiKey = getStoredGeminiApiKey();
        if (!apiKey) {
          setAiDirectorError('Please add your Gemini API key in Settings before generating captions.');
          setIsSettingsOpen(true);
          return;
        }
        const captionClip = videoClips[0];
        const targetAsset = captionClip
          ? assetsRef.current.get(captionClip.assetId) ?? firstVideoAsset
          : firstVideoAsset;
        if (!targetAsset || targetAsset.kind !== 'video') return;

        const controller = new AbortController();
        aiDirectorAbortRef.current = controller;
        setIsRunningAiDirector(true);
        setAiDirectorStep('analyzing');
        setAiDirectorStatus('Extracting audio for captions...');

        try {
          const extractStart = captionClip ? captionClip.sourceOffset : 0;
          const extractEnd = captionClip
            ? Math.min(
                captionClip.sourceDuration,
                captionClip.sourceOffset + captionClip.duration * captionClip.speed
              )
            : targetAsset.duration;
          const timelineOffset = captionClip ? captionClip.start : 0;

          const extracted = await extractAudioFromTrimmedRange({
            file: targetAsset.file,
            start: extractStart,
            end: Math.max(extractStart + 0.5, extractEnd),
            duration: targetAsset.duration,
            signal: controller.signal,
            onProgress: (p) => {
              if (aiDirectorAbortRef.current === controller && p.phase === 'loading' && p.statusText) {
                setAiDirectorStatus(p.statusText);
              }
            },
          });

          if (aiDirectorAbortRef.current !== controller || controller.signal.aborted) return;
          setAiDirectorStep('asking');
          setAiDirectorStatus('Asking Gemini for timestamped captions...');

          const generated = await generateCaptionsWithGemini({
            apiKey,
            audioBytes: extracted.bytes,
            mimeType: extracted.mimeType,
            clipDuration: extracted.duration,
            language: captionLanguage,
            signal: controller.signal,
          });

          if (aiDirectorAbortRef.current !== controller || controller.signal.aborted) return;
          setAiDirectorStep('building');
          setAiDirectorStatus('Building captions plan...');
          setAiDirectorPlan({
            summary:
              generated.length > 0
                ? `Generated ${generated.length} timestamped captions.`
                : 'No spoken words were detected in this audio range.',
            source: 'gemini',
            items:
              generated.length > 0
                ? [
                    {
                      id: 'ai_auto_captions',
                      label: `Add ${generated.length} auto captions`,
                      checked: true,
                      payload: {
                        type: 'set_captions',
                        captions: generated,
                        timelineOffset,
                      },
                    },
                  ]
                : [],
          });
          setAiDirectorStatus(null);
        } catch (err) {
          if (
            aiDirectorAbortRef.current === controller &&
            !(err instanceof DOMException && err.name === 'AbortError')
          ) {
            const rawMsg = err instanceof Error ? err.message : 'Auto captions failed.';
            setAiDirectorError(redactApiKey(rawMsg, apiKey));
          }
        } finally {
          if (aiDirectorAbortRef.current === controller) {
            aiDirectorAbortRef.current = null;
            setIsRunningAiDirector(false);
            setAiDirectorStep('idle');
          }
        }
        return;
      }

      const presetPromptMap: Record<
        Exclude<AiDirectorPresetId, 'remove-silences' | 'auto-captions'>,
        string
      > = {
        'remove-filler':
          'Remove filler words (um, uh, like), repeated phrases, long pauses, and bad takes/mistakes using cut_range.',
        'highlights-30':
          'Select the best and most engaging moments totaling about 30 seconds using keep_range actions, and add a short title if helpful.',
        'highlights-60':
          'Select the best and most engaging moments totaling about 60 seconds using keep_range actions, and add a short title if helpful.',
      };

      const promptText = presetPromptMap[preset];
      setAiDirectorPrompt(promptText);
      await executeGeminiDirectorRequest(promptText, false);
    },
    [
      captionLanguage,
      ensureVideoClipsAnalyzed,
      executeGeminiDirectorRequest,
      firstVideoAsset,
      isBusy,
      videoClips,
    ]
  );

  const handleConfirmAiVisualProxy = useCallback(
    (includeProxy: boolean) => {
      const pending = aiDirectorPendingVisualPrompt;
      if (!pending) return;
      setAiDirectorPendingVisualPrompt(null);
      void executeGeminiDirectorRequest(pending, includeProxy);
    },
    [aiDirectorPendingVisualPrompt, executeGeminiDirectorRequest]
  );

  const handleCancelAiDirector = useCallback(() => {
    const controller = aiDirectorAbortRef.current;
    aiDirectorAbortRef.current = null;
    controller?.abort();
    setIsRunningAiDirector(false);
    setAiDirectorStep('idle');
    setAiDirectorStatus(null);
  }, []);

  const handleToggleAiPlanItem = useCallback((itemId: string) => {
    setAiDirectorPlan((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        items: prev.items.map((item) =>
          item.id === itemId ? { ...item, checked: !item.checked } : item
        ),
      };
    });
  }, []);

  const handleApplyAiDirectorPlan = useCallback(() => {
    if (!aiDirectorPlan) return;
    const actions = buildAiDirectorApplyActions(editorState, aiDirectorPlan.items);
    if (actions.length === 0) return;

    for (const action of actions) {
      dispatch(action);
    }
    setSelectedTransitionClipId(null);
    setIsPlaying(false);
    setAiDirectorPlan(null);
    setAiDirectorStatus('Applied AI Director plan (Ctrl/Cmd+Z to undo).');
  }, [aiDirectorPlan, editorState]);

  const handleDownloadSrt = useCallback(() => {
    if (captionSegments.length === 0) return;
    const srt = captionsToSrt(captionSegments);
    const blob = new Blob([srt], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const safeName = (project.name || 'captions').replace(/[^a-zA-Z0-9._-]+/g, '_');
    a.download = `${safeName}.srt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, [captionSegments, project.name]);

  const handleExport = useCallback(async () => {
    const latestProject = projectRef.current;
    const latestAssets = assetsRef.current;
    const latestValidation = validateProjectForExport(latestProject, latestAssets);
    if (!latestValidation.ok || isBusy) return;

    const latestVideoClips =
      latestProject.tracks
        .find((t) => t.kind === 'video')
        ?.clips.filter((c): c is VideoClip => c.type === 'video') ?? [];
    let latestFirstVideo: MediaAsset | null = null;
    if (latestVideoClips[0]) {
      const fromClip = latestAssets.get(latestVideoClips[0].assetId);
      if (fromClip && fromClip.kind === 'video') {
        latestFirstVideo = fromClip;
      }
    }
    if (!latestFirstVideo) {
      for (const asset of latestAssets.values()) {
        if (asset.kind === 'video') {
          latestFirstVideo = asset;
          break;
        }
      }
    }

    const runFingerprint = createExportOutputFingerprint(latestProject);
    const controller = new AbortController();
    exportAbortRef.current = controller;
    setIsExporting(true);
    setIsPlaying(false);
    setExportError(null);
    clearExportResult(false);
    setRenderProgress({ phase: 'loading', progress: 0, statusText: 'Loading ffmpeg core...' });

    try {
      const result = await renderProjectExport({
        videoFile: latestFirstVideo?.file ?? null,
        project: latestProject,
        assets: latestAssets,
        videoWidth: latestFirstVideo?.width,
        videoHeight: latestFirstVideo?.height,
        signal: controller.signal,
        onProgress: (p) => {
          if (exportAbortRef.current !== controller || controller.signal.aborted) return;
          setRenderProgress(p);
        },
      });
      if (exportAbortRef.current !== controller || controller.signal.aborted) return;
      const resultUrl = URL.createObjectURL(result.blob);
      exportResultUrlRef.current = resultUrl;
      setExportedFingerprint(runFingerprint);
      setExportResult(result);
      setExportResultUrl(resultUrl);
      setIsExportResultStale(false);
    } catch (err) {
      if (
        exportAbortRef.current === controller &&
        !(err instanceof DOMException && err.name === 'AbortError')
      ) {
        setExportError(err instanceof Error ? err.message : 'Export failed.');
      }
    } finally {
      if (exportAbortRef.current === controller) {
        exportAbortRef.current = null;
        setIsExporting(false);
        setRenderProgress(null);
      }
    }
  }, [clearExportResult, isBusy]);

  const handleCancelExport = useCallback(() => {
    const controller = exportAbortRef.current;
    exportAbortRef.current = null;
    controller?.abort();
    setIsExporting(false);
    setRenderProgress(null);
  }, []);

  // Global NLE keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isSettingsOpen || isExportOpen || isImportPlanOpen || isBusy) return;

      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      const isTextInput =
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        Boolean(target?.isContentEditable) ||
        (tag === 'INPUT' &&
          !['range', 'checkbox', 'radio', 'button'].includes(
            (target as HTMLInputElement).type
          ));

      if (isTextInput) return;

      const mod = e.metaKey || e.ctrlKey;
      const keyLower = e.key.toLowerCase();

      if (mod && keyLower === 'z') {
        e.preventDefault();
        if (e.shiftKey) dispatch({ type: 'REDO' });
        else dispatch({ type: 'UNDO' });
        return;
      }

      if (mod && keyLower === 'y') {
        e.preventDefault();
        dispatch({ type: 'REDO' });
        return;
      }

      if (mod && keyLower === 'd') {
        e.preventDefault();
        if (selectedClipId) dispatch({ type: 'DUPLICATE_CLIP', clipId: selectedClipId });
        return;
      }

      if (e.code === 'Space') {
        if (projectDuration > 0 || firstVideoAsset) {
          e.preventDefault();
          handleTogglePlay();
        }
        return;
      }

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setIsPlaying(false);
        dispatch({ type: 'STEP_PLAYHEAD', deltaSeconds: e.shiftKey ? -1 : -1 / 30 });
        return;
      }

      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setIsPlaying(false);
        dispatch({ type: 'STEP_PLAYHEAD', deltaSeconds: e.shiftKey ? 1 : 1 / 30 });
        return;
      }

      if (!mod && keyLower === 's') {
        if (projectDuration > 0) {
          e.preventDefault();
          dispatch({ type: 'SPLIT_CLIP_AT_PLAYHEAD' });
        }
        return;
      }

      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selectedClipId) {
          e.preventDefault();
          dispatch({ type: 'DELETE_CLIP', clipId: selectedClipId });
        }
        return;
      }

      if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        dispatch({ type: 'SET_ZOOM', zoomPxPerSec: zoomPxPerSec + 15 });
        return;
      }

      if (e.key === '-') {
        e.preventDefault();
        dispatch({ type: 'SET_ZOOM', zoomPxPerSec: zoomPxPerSec - 15 });
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    firstVideoAsset,
    handleTogglePlay,
    isBusy,
    isExportOpen,
    isImportPlanOpen,
    isSettingsOpen,
    projectDuration,
    selectedClipId,
    zoomPxPerSec,
  ]);

  const firstClipSizeLabel =
    firstVideoAsset && firstVideoAsset.width > 0 && firstVideoAsset.height > 0
      ? `${firstVideoAsset.width}×${firstVideoAsset.height}`
      : null;

  return (
    <div className="min-h-screen bg-[#0B0D11] text-slate-100">
      {/* Desktop-first viewport notice (< 1024px) */}
      <div className="flex min-h-screen flex-col items-center justify-center p-6 text-center lg:hidden">
        <div className="max-w-sm rounded-lg border border-[#232A38] bg-[#131720] p-6">
          <Monitor className="mx-auto mb-3 h-7 w-7 text-blue-400" aria-hidden="true" />
          <h1 className="text-base font-semibold text-slate-100">
            Desktop screen required
          </h1>
          <p className="mt-2 text-xs leading-relaxed text-slate-400">
            Maya Video Studio&apos;s timeline editor is designed for desktop viewports at least 1024px wide. Please widen your browser window or open on a desktop device.
          </p>
        </div>
      </div>

      {/* Full desktop timeline editor (>= 1024px) */}
      <div className="hidden h-screen flex-col overflow-hidden lg:flex">
        <TopBar
          projectName={project.name}
          onProjectNameChange={(name) => dispatch({ type: 'SET_PROJECT_NAME', name })}
          canUndo={canUndo(editorState.history)}
          canRedo={canRedo(editorState.history)}
          onUndo={() => dispatch({ type: 'UNDO' })}
          onRedo={() => dispatch({ type: 'REDO' })}
          hasApiKey={Boolean(storedApiKey)}
          onOpenImportPlan={() => setIsImportPlanOpen(true)}
          onOpenSettings={() => setIsSettingsOpen(true)}
          onOpenExport={handleOpenExport}
          canExport={projectValidation.ok}
          isBusy={isBusy}
        />

        <div className="flex min-h-0 flex-1 overflow-hidden">
          <LeftMediaPanel
            activeTab={leftTab}
            onTabChange={setLeftTab}
            assets={assetList}
            totalVideoBytes={totalVideoBytes}
            videoClipCount={videoClips.length}
            isLoadingMedia={isLoadingMedia}
            mediaError={mediaError}
            onDismissMediaError={() => setMediaError(null)}
            onImportVideos={(files) => void handleImportVideos(files)}
            onImportAudios={(files) => void handleImportAudios(files)}
            onImportImages={(files) => void handleImportImages(files)}
            onImportFiles={(files) => void handleImportFiles(files)}
            onAddAssetToTimeline={handleAddAssetToTimeline}
            onRemoveAsset={handleRemoveAsset}
            onAddTextClip={handleAddTextClip}
            onAddEffectClip={handleAddEffectClip}
            hasVideo={Boolean(firstVideoAsset)}
            hasApiKey={Boolean(storedApiKey)}
            captionLanguage={captionLanguage}
            onCaptionLanguageChange={setCaptionLanguage}
            isGeneratingCaptions={isGeneratingCaptions}
            captionStatus={captionStatus}
            captionError={captionError}
            hasCaptions={captionSegments.length > 0}
            onGenerateCaptions={() => void handleGenerateCaptions()}
            onCancelCaptions={handleCancelCaptions}
            onDownloadSrt={handleDownloadSrt}
            onOpenSettings={() => setIsSettingsOpen(true)}
            aiDirectorPrompt={aiDirectorPrompt}
            onAiDirectorPromptChange={(val) => {
              setAiDirectorPrompt(val);
              setAiDirectorError(null);
            }}
            isRunningAiDirector={isRunningAiDirector}
            aiDirectorStep={aiDirectorStep}
            aiDirectorStatus={aiDirectorStatus}
            aiDirectorError={aiDirectorError}
            aiDirectorPlan={aiDirectorPlan}
            aiDirectorPendingVisualPrompt={aiDirectorPendingVisualPrompt}
            onRunAiDirectorPrompt={handleRunAiDirectorPrompt}
            onRunAiDirectorPreset={(preset) => void handleRunAiDirectorPreset(preset)}
            onConfirmAiVisualProxy={handleConfirmAiVisualProxy}
            onCancelAiVisualProxy={() => setAiDirectorPendingVisualPrompt(null)}
            onCancelAiDirector={handleCancelAiDirector}
            onToggleAiPlanItem={handleToggleAiPlanItem}
            onApplyAiDirectorPlan={handleApplyAiDirectorPlan}
            onDiscardAiDirectorPlan={() => {
              setAiDirectorPlan(null);
              setAiDirectorStatus(null);
            }}
            isBusy={isBusy}
          />

          <PreviewCanvas
            project={project}
            assets={assetsMap}
            playhead={playhead}
            selectedClipId={selectedClipId}
            isPlaying={isPlaying}
            isPreviewMuted={isPreviewMuted}
            isBusy={isBusy}
            onTogglePlay={handleTogglePlay}
            onPlayheadChange={handlePlayheadChange}
            onStepFrame={handleStepFrame}
            onTogglePreviewMuted={() => setIsPreviewMuted((p) => !p)}
            onSelectClip={handleSelectClip}
            onBeginDragTransaction={handleBeginDragTransaction}
            onUpdateClipProps={handleUpdateClipProps}
            onCommitDragTransaction={handleCommitDragTransaction}
            onSplitAtPlayhead={handleSplitAtPlayhead}
            onImportVideos={(files) => void handleImportVideos(files)}
          />

          <InspectorPanel
            selectedClip={selectedClip}
            selectedTransition={selectedTransition}
            hasCaptions={captionSegments.length > 0}
            onUpdateClip={handleUpdateClipProps}
            onDeleteClip={handleDeleteClip}
            onSetVideoTransition={handleSetVideoTransition}
            onApplyAnimationToAllCaptions={handleApplyAnimationToAllCaptions}
            disabled={isBusy}
          />
        </div>

        <Timeline
          project={project}
          assets={assetsMap}
          playhead={playhead}
          selectedClipId={selectedClipId}
          selectedTransitionClipId={selectedTransitionClipId}
          zoomPxPerSec={zoomPxPerSec}
          snapEnabled={snapEnabled}
          disabled={isBusy}
          onSelectClip={handleSelectClip}
          onSelectTransition={handleSelectTransition}
          onPlayheadChange={handlePlayheadChange}
          onZoomChange={(zoom) => dispatch({ type: 'SET_ZOOM', zoomPxPerSec: zoom })}
          onToggleSnap={() => dispatch({ type: 'TOGGLE_SNAP' })}
          onBeginDragTransaction={handleBeginDragTransaction}
          onMoveClip={handleMoveClip}
          onResizeClip={handleResizeClip}
          onCommitDragTransaction={handleCommitDragTransaction}
          onSplitAtPlayhead={handleSplitAtPlayhead}
          onDuplicateSelected={handleDuplicateSelected}
          onDeleteSelected={handleDeleteSelected}
          onAddTrackRow={(kind) => dispatch({ type: 'ADD_TRACK_ROW', kind })}
          onDeleteTrackRow={(trackId) => dispatch({ type: 'DELETE_TRACK_ROW', trackId })}
          onRemoveEmptyTrackRows={() => dispatch({ type: 'REMOVE_EMPTY_TRACK_ROWS' })}
          onToggleTrackMute={(trackId) => dispatch({ type: 'TOGGLE_TRACK_MUTE', trackId })}
          onToggleTrackHide={(trackId) => dispatch({ type: 'TOGGLE_TRACK_HIDE', trackId })}
          onDropAssetOnTimeline={handleDropAssetOnTimeline}
        />
      </div>

      <SettingsDialog
        isOpen={isSettingsOpen}
        hasStoredKey={Boolean(storedApiKey)}
        storedKeyPreview={storedApiKey}
        onClose={() => setIsSettingsOpen(false)}
        onSaveKey={handleSaveApiKey}
        onRemoveKey={handleRemoveApiKey}
        onClearFfmpegCache={() => clearCachedFfmpegCore()}
      />

      <ImportEditPlanDialog
        isOpen={isImportPlanOpen}
        assets={assetsMap}
        hasExistingTimelineContent={hasExistingTimeline}
        existingClipCount={existingClipCount}
        onClose={() => setIsImportPlanOpen(false)}
        onApplyPlan={handleApplyEditPlan}
        onOpenExport={() => {
          setIsImportPlanOpen(false);
          handleOpenExport();
        }}
      />

      <ExportDialog
        isOpen={isExportOpen}
        project={project}
        requiresReencode={requiresReencode}
        projectDuration={projectDuration}
        sourceDuration={maxSourceDuration}
        firstClipSizeLabel={firstClipSizeLabel}
        validationError={projectValidation.ok ? null : projectValidation.error}
        isExporting={isExporting}
        progress={renderProgress}
        exportError={exportError}
        exportResult={exportResult}
        exportResultUrl={exportResultUrl}
        exportedFingerprint={exportedFingerprint}
        isResultStale={isExportResultStale}
        onClose={() => setIsExportOpen(false)}
        onModeChange={(mode: ExportMode) => dispatch({ type: 'SET_EXPORT_MODE', mode })}
        onSettingsChange={(settings: ExportSettings) =>
          dispatch({ type: 'SET_EXPORT_SETTINGS', settings })
        }
        onExport={() => void handleExport()}
        onCancelExport={handleCancelExport}
        onClearResult={clearExportResult}
      />
    </div>
  );
}
