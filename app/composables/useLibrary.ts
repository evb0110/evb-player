import type {IFolder, IPlaylist, ITrackProgress, IMediaTrack, IRecentFolder, IRecentFolderSummary, TFolderProgress} from '../../shared/types';
import {toRaw} from 'vue';
import {useI18n} from 'vue-i18n';
import {messages} from '../../shared/i18n';
import {playlistTracks} from '../../shared/playlist';
import {readRecentFolderSummaries} from '../platform/browserStorage';
import {getPlayerApi} from '../utils/playerApi';

interface IProgressMutation {
  revision: number;
  progress: ITrackProgress | null;
}

interface IProgressMutationState {
  folderClearRevision: number;
  tracks: Map<string, IProgressMutation>;
  pendingRevisions: Set<number>;
}

interface IProgressReadSnapshot {
  revision: number;
  pendingRevisions: Set<number>;
}

type TProgressWriteKind = 'save' | 'clear-track' | 'clear-folder';

interface IProgressWrite {
  folderId: string;
  kind: TProgressWriteKind;
  trackId?: string;
  previousFolderProgress?: TFolderProgress;
  previousProgress?: ITrackProgress;
  progress?: ITrackProgress;
  revision: number;
  status: 'failed' | 'queued';
}

export function useLibrary() {
  const {t, locale} = useI18n();
  const recentFolders = useState<IRecentFolderSummary[]>('evb-player-recent', () => (typeof window === 'undefined' || window.evbPlayer ? [] : readRecentFolderSummaries()));
  const openFolders = useState<IFolder[]>('evb-player-open', () => []);
  const activeTab = useState<string>('evb-player-active-tab', () => 'library');
  const playbackFolderId = useState<string | null>('evb-player-playback-folder', () => null);
  const progressByFolder = useState<Record<string, TFolderProgress>>('evb-player-progress', () => ({}));
  const selectedTrackByFolder = useState<Record<string, string>>('evb-player-selected-track', () => ({}));
  const loading = useState<boolean>('evb-player-loading', () => false);
  const loadingMessage = useState<string>('evb-player-loading-message', () => t('library.scanningFolder'));
  const error = useState<string>('evb-player-error', () => '');
  const progressError = useState<string>('evb-player-progress-error', () => '');
  let progressWriteQueue: Promise<void> = Promise.resolve();
  let playlistWriteQueue: Promise<void> = Promise.resolve();
  let operationGeneration = 0;
  const progressRevisionByFolder = new Map<string, number>();
  const progressMutationsByFolder = new Map<string, IProgressMutationState>();
  const progressWrites = new Map<string, IProgressWrite>();

  const currentFolder = computed(() => openFolders.value.find((folder) => folder.id === activeTab.value) ?? null);
  const playbackFolder = computed(() => openFolders.value.find((folder) => folder.id === playbackFolderId.value) ?? null);
  const currentTrack = computed(() => selectedTrack(currentFolder.value));
  const playbackTrack = computed(() => selectedTrack(playbackFolder.value));

  function selectedTrack(folder: IFolder | null) {
    if (!folder) {
      return null;
    }
    const selectedTrackId = selectedTrackByFolder.value[folder.id];
    const tracks = playlistTracks(folder);
    return tracks.find((track) => track.id === selectedTrackId) ?? tracks[0] ?? null;
  }

  function getApi() {
    return import.meta.client ? getPlayerApi() : null;
  }

  function messageFor(cause: unknown, fallback: string) {
    const knownMainMessages = Object.values(messages[locale.value as keyof typeof messages].main);
    if (cause instanceof Error && knownMainMessages.some((message) => message === cause.message)) {
      return cause.message;
    }
    return fallback;
  }

  function beginOperation(message: string) {
    const generation = ++operationGeneration;
    loading.value = true;
    loadingMessage.value = message;
    error.value = '';
    return generation;
  }

  function isCurrentOperation(generation: number) {
    return generation === operationGeneration;
  }

  function endOperation(generation: number) {
    if (!isCurrentOperation(generation)) {
      return;
    }
    loading.value = false;
    loadingMessage.value = '';
  }

  function invalidatePendingOperations() {
    operationGeneration += 1;
    loading.value = false;
    loadingMessage.value = '';
  }

  function enqueueProgressWrite(write: () => Promise<void>) {
    const nextWrite = progressWriteQueue.then(write, write);
    progressWriteQueue = nextWrite.catch(() => undefined);
    return nextWrite;
  }

  function progressFor(folderId: string) {
    return progressByFolder.value[folderId] ?? {};
  }

  function findResumeTrack(folder: IFolder) {
    const tracks = playlistTracks(folder);
    const inProgressTracks = tracks
      .filter((track) => {
        const trackState = trackProgress(track.folderId, track.id);
        return Boolean(trackState && !trackState.completed && trackState.position > 1);
      })
      .sort((left, right) => (trackProgress(right.folderId, right.id)?.updatedAt ?? 0) - (trackProgress(left.folderId, left.id)?.updatedAt ?? 0));
    return inProgressTracks[0] ?? tracks.find((track) => !trackProgress(track.folderId, track.id)?.completed) ?? tracks[0] ?? null;
  }

  function mutationStateFor(folderId: string) {
    const existing = progressMutationsByFolder.get(folderId);
    if (existing) {
      return existing;
    }
    const state: IProgressMutationState = {
      folderClearRevision: 0,
      tracks: new Map(),
      pendingRevisions: new Set(),
    };
    progressMutationsByFolder.set(folderId, state);
    return state;
  }

  function nextProgressRevision(folderId: string) {
    const revision = (progressRevisionByFolder.get(folderId) ?? 0) + 1;
    progressRevisionByFolder.set(folderId, revision);
    mutationStateFor(folderId).pendingRevisions.add(revision);
    return revision;
  }

  function recordTrackMutation(folderId: string, trackId: string, progress: ITrackProgress | null) {
    const revision = nextProgressRevision(folderId);
    mutationStateFor(folderId).tracks.set(trackId, {revision, progress});
    return revision;
  }

  function recordFolderClear(folderId: string) {
    const revision = nextProgressRevision(folderId);
    mutationStateFor(folderId).folderClearRevision = revision;
    return revision;
  }

  function progressReadSnapshot(folderId: string): IProgressReadSnapshot {
    const state = progressMutationsByFolder.get(folderId);
    return {
      revision: progressRevisionByFolder.get(folderId) ?? 0,
      pendingRevisions: new Set(state?.pendingRevisions ?? []),
    };
  }

  function mergeProgressRead(folderId: string, loadedProgress: TFolderProgress, snapshot: IProgressReadSnapshot) {
    const state = progressMutationsByFolder.get(folderId);
    if (!state) {
      return loadedProgress;
    }

    const mergedProgress = {...loadedProgress};
    const folderWasLocallyCleared = state.folderClearRevision > 0;
    if (folderWasLocallyCleared) {
      for (const trackId of Object.keys(mergedProgress)) {
        delete mergedProgress[trackId];
      }
    }

    for (const [trackId, mutation] of state.tracks) {
      if (folderWasLocallyCleared && mutation.revision <= state.folderClearRevision) {
        continue;
      }
      const mutationMustWin = mutation.revision > snapshot.revision
        || snapshot.pendingRevisions.has(mutation.revision)
        || (folderWasLocallyCleared && mutation.revision > state.folderClearRevision);
      if (!mutationMustWin) {
        continue;
      }
      if (mutation.progress) {
        mergedProgress[trackId] = mutation.progress;
      } else {
        delete mergedProgress[trackId];
      }
    }
    return mergedProgress;
  }

  function progressWriteKey(write: IProgressWrite) {
    return `${write.folderId}:${write.revision}:${write.kind}:${write.trackId ?? ''}`;
  }

  function markProgressPersisted(write: IProgressWrite) {
    mutationStateFor(write.folderId).pendingRevisions.delete(write.revision);
    progressWrites.delete(progressWriteKey(write));
  }

  function hasFailedProgressWrites() {
    return [...progressWrites.values()].some((write) => write.status === 'failed');
  }

  function isCurrentProgressWrite(write: IProgressWrite) {
    const state = mutationStateFor(write.folderId);
    if (write.kind === 'clear-folder') {
      const rolledBackFailedClear = write.status === 'failed' && state.folderClearRevision === 0;
      return (state.folderClearRevision === write.revision || rolledBackFailedClear)
        && (progressRevisionByFolder.get(write.folderId) ?? 0) === write.revision;
    }
    return state.tracks.get(write.trackId ?? '')?.revision === write.revision
      && state.folderClearRevision <= write.revision;
  }

  function rollbackFailedClear(write: IProgressWrite) {
    if (write.kind === 'save' || !isCurrentProgressWrite(write)) {
      return;
    }

    const nextProgress = {...progressByFolder.value};
    if (write.kind === 'clear-folder') {
      if (write.previousFolderProgress && Object.keys(write.previousFolderProgress).length > 0) {
        nextProgress[write.folderId] = {...write.previousFolderProgress};
      } else {
        delete nextProgress[write.folderId];
      }
    } else {
      const folderProgress = {...(nextProgress[write.folderId] ?? {})};
      if (write.previousProgress) {
        folderProgress[write.trackId ?? ''] = write.previousProgress;
      } else {
        delete folderProgress[write.trackId ?? ''];
      }
      if (Object.keys(folderProgress).length > 0) {
        nextProgress[write.folderId] = folderProgress;
      } else {
        delete nextProgress[write.folderId];
      }
    }
    progressByFolder.value = nextProgress;
    const state = mutationStateFor(write.folderId);
    state.pendingRevisions.delete(write.revision);
    if (write.kind === 'clear-folder') {
      state.folderClearRevision = 0;
    }
  }

  async function persistProgressWrite(write: IProgressWrite, fallback: string) {
    const api = await getApi();
    if (!api) {
      markProgressPersisted(write);
      return;
    }
    write.status = 'queued';
    try {
      await enqueueProgressWrite(async () => {
        if (write.kind === 'save' && write.progress) {
          await api.saveTrackProgress({folderId: write.folderId, trackId: write.trackId ?? '', progress: write.progress});
        } else if (write.kind === 'clear-track') {
          await api.clearTrackProgress(write.folderId, write.trackId ?? '');
        } else {
          await api.clearFolderProgress(write.folderId);
        }
      });
      markProgressPersisted(write);
      if (!hasFailedProgressWrites()) {
        progressError.value = '';
      }
    } catch (cause) {
      write.status = 'failed';
      rollbackFailedClear(write);
      progressError.value = messageFor(cause, fallback);
      throw cause;
    }
  }

  function discardProgressWrite(write: IProgressWrite) {
    const state = mutationStateFor(write.folderId);
    state.pendingRevisions.delete(write.revision);
    if (write.kind === 'clear-folder' && state.folderClearRevision === write.revision) {
      state.folderClearRevision = 0;
    }
    progressWrites.delete(progressWriteKey(write));
  }

  async function loadFolderProgress(folderId: string, generation: number) {
    const api = await getApi();
    if (!api) {
      return true;
    }
    const snapshot = progressReadSnapshot(folderId);
    const loadedProgress = await api.getFolderProgress(folderId);
    if (!isCurrentOperation(generation)) {
      return false;
    }
    const nextProgress = mergeProgressRead(folderId, loadedProgress ?? {}, snapshot);
    progressByFolder.value = {
      ...progressByFolder.value,
      [folderId]: nextProgress,
    };
    return true;
  }

  async function loadTrackProgress(tracks: IMediaTrack[]) {
    const generation = operationGeneration;
    const folderIds = [...new Set(tracks.map((track) => track.folderId))];
    for (const folderId of folderIds) {
      if (!await loadFolderProgress(folderId, generation)) {
        return false;
      }
    }
    return true;
  }

  async function openFolderTab(folder: IFolder, generation: number) {
    const progressFolderIds = [...new Set([folder.id, ...folder.addedTracks.map((track) => track.folderId)])];
    for (const folderId of progressFolderIds) {
      if (!await loadFolderProgress(folderId, generation) || !isCurrentOperation(generation)) {
        return false;
      }
    }

    const existingFolder = openFolders.value.find((tab) => tab.id === folder.id);
    openFolders.value = existingFolder
      ? openFolders.value.map((tab) => tab.id === folder.id ? folder : tab)
      : [...openFolders.value, folder];

    const selectedTrackId = selectedTrackByFolder.value[folder.id];
    const tracks = playlistTracks(folder);
    if (!tracks.some((track) => track.id === selectedTrackId)) {
      selectedTrackByFolder.value = {
        ...selectedTrackByFolder.value,
        [folder.id]: findResumeTrack(folder)?.id ?? '',
      };
    }
    activeTab.value = folder.id;
    playbackFolderId.value = folder.id;
    return true;
  }

  async function load() {
    const api = await getApi();
    if (!api) {
      return;
    }
    const generation = beginOperation(t('library.loadingLibrary'));
    try {
      const loadedRecentFolders = await api.getRecentFolders();
      if (!isCurrentOperation(generation)) {
        return;
      }
      recentFolders.value = loadedRecentFolders;

      const restoredFolder = await api.restoreLastFolder();
      if (!restoredFolder || !isCurrentOperation(generation)) {
        return;
      }
      if (await openFolderTab(restoredFolder, generation) && isCurrentOperation(generation)) {
        const refreshedRecentFolders = await api.getRecentFolders();
        if (isCurrentOperation(generation)) {
          recentFolders.value = refreshedRecentFolders;
        }
      }
    } catch (cause) {
      if (isCurrentOperation(generation)) {
        error.value = messageFor(cause, t('library.loadFailed'));
      }
    } finally {
      endOperation(generation);
    }
  }

  async function openFolder() {
    const api = await getApi();
    if (!api) {
      return;
    }
    const generation = beginOperation(t('library.scanningFolder'));
    try {
      const folder = await api.chooseFolder();
      if (!folder || !isCurrentOperation(generation)) {
        return;
      }
      const refreshedRecentFolders = await api.getRecentFolders();
      if (!isCurrentOperation(generation)) {
        return;
      }
      recentFolders.value = refreshedRecentFolders;
      if (isCurrentOperation(generation)) {
        await openFolderTab(folder, generation);
      }
    } catch (cause) {
      if (isCurrentOperation(generation)) {
        error.value = messageFor(cause, t('library.chooseFailed'));
      }
    } finally {
      endOperation(generation);
    }
  }

  async function openRecentFolder(recentFolder: IRecentFolder) {
    const api = await getApi();
    if (!api) {
      return;
    }
    const generation = beginOperation(t('library.openingFolder'));
    try {
      const folder = await api.openRecentFolder(recentFolder.rootPath, recentFolder.id);
      if (!folder || !isCurrentOperation(generation)) {
        return;
      }
      const refreshedRecentFolders = await api.getRecentFolders();
      if (!isCurrentOperation(generation)) {
        return;
      }
      recentFolders.value = refreshedRecentFolders;
      if (isCurrentOperation(generation)) {
        await openFolderTab(folder, generation);
      }
    } catch (cause) {
      if (isCurrentOperation(generation)) {
        error.value = messageFor(cause, t('library.recentFailed'));
      }
    } finally {
      endOperation(generation);
    }
  }

  async function removeRecentFolder(recentFolder: IRecentFolder) {
    const api = await getApi();
    if (!api) {
      return;
    }
    const generation = beginOperation(t('library.removingFolder'));
    try {
      await api.removeRecentFolder(recentFolder.rootPath, recentFolder.id);
      if (!isCurrentOperation(generation)) {
        return;
      }
      recentFolders.value = recentFolders.value.filter((candidate) => candidate.id !== recentFolder.id);
      // Its files can't be played once it leaves the Library; saved playlists keep the entries for its return.
      openFolders.value = openFolders.value.map((folder) => folder.addedTracks.some((track) => track.folderId === recentFolder.id)
        ? {...folder, addedTracks: folder.addedTracks.filter((track) => track.folderId !== recentFolder.id)}
        : folder);
      closeFolderState(recentFolder.id);
      try {
        const refreshedRecentFolders = await api.getRecentFolders();
        if (isCurrentOperation(generation)) {
          recentFolders.value = refreshedRecentFolders;
        }
      } catch (cause) {
        if (isCurrentOperation(generation)) {
          error.value = messageFor(cause, t('library.refreshFailed'));
        }
      }
    } catch (cause) {
      if (isCurrentOperation(generation)) {
        error.value = messageFor(cause, t('library.removeFailed'));
      }
    } finally {
      endOperation(generation);
    }
  }

  async function refreshRecentFolders() {
    const api = await getApi();
    if (!api) {
      return;
    }
    try {
      recentFolders.value = await api.getRecentFolders();
    } catch (cause) {
      error.value = messageFor(cause, t('library.loadFailed'));
    }
  }

  function selectTrack(track: IMediaTrack) {
    const folder = playbackFolder.value;
    if (!folder || !playlistTracks(folder).some((candidate) => candidate.id === track.id)) {
      return;
    }
    invalidatePendingOperations();
    selectedTrackByFolder.value = {
      ...selectedTrackByFolder.value,
      [folder.id]: track.id,
    };
  }

  function closeFolderState(folderId: string) {
    const folderIndex = openFolders.value.findIndex((folder) => folder.id === folderId);
    if (folderIndex === -1) {
      if (activeTab.value !== 'library' && !openFolders.value.some((folder) => folder.id === activeTab.value)) {
        activeTab.value = 'library';
      }
      return;
    }

    openFolders.value = openFolders.value.filter((folder) => folder.id !== folderId);
    if (activeTab.value === folderId) {
      const nextFolder = openFolders.value[folderIndex] ?? openFolders.value[folderIndex - 1];
      activeTab.value = nextFolder?.id ?? 'library';
    } else if (activeTab.value !== 'library' && !openFolders.value.some((folder) => folder.id === activeTab.value)) {
      activeTab.value = 'library';
    }
    if (playbackFolderId.value === folderId) {
      playbackFolderId.value = activeTab.value === 'library' ? null : activeTab.value;
    }
  }

  function closeFolder(folderId: string) {
    invalidatePendingOperations();
    closeFolderState(folderId);
    const apiPromise = getApi();
    if (apiPromise) {
      void apiPromise.then((api) => api.closeFolder(folderId)).catch(() => undefined);
    }
  }

  function setActiveTab(tabId: string) {
    invalidatePendingOperations();
    activeTab.value = tabId === 'library' || openFolders.value.some((folder) => folder.id === tabId) ? tabId : 'library';
    // Library is navigation only. Keep the same media owner until another folder is selected or closed.
    if (activeTab.value !== 'library') {
      playbackFolderId.value = activeTab.value;
    }
  }

  function trackProgress(folderId: string, trackId: string): ITrackProgress | null {
    return progressByFolder.value[folderId]?.[trackId] ?? null;
  }

  async function saveProgress(folderId: string, trackId: string, progress: ITrackProgress) {
    const revision = recordTrackMutation(folderId, trackId, progress);
    progressByFolder.value = {
      ...progressByFolder.value,
      [folderId]: {
        ...(progressByFolder.value[folderId] ?? {}),
        [trackId]: progress,
      },
    };
    const api = await getApi();
    if (!api) {
      mutationStateFor(folderId).pendingRevisions.delete(revision);
      return;
    }
    const write: IProgressWrite = {folderId, kind: 'save', trackId, progress, revision, status: 'queued'};
    progressWrites.set(progressWriteKey(write), write);
    await persistProgressWrite(write, t('library.progressWriteFailed'));
  }

  async function clearTrackProgress(folderId: string, trackId: string) {
    const previousProgress = progressByFolder.value[folderId]?.[trackId];
    const revision = recordTrackMutation(folderId, trackId, null);
    const folderProgress = {...(progressByFolder.value[folderId] ?? {})};
    delete folderProgress[trackId];
    const nextProgress = {...progressByFolder.value};
    if (Object.keys(folderProgress).length === 0) {
      delete nextProgress[folderId];
    } else {
      nextProgress[folderId] = folderProgress;
    }
    progressByFolder.value = nextProgress;
    const api = await getApi();
    if (!api) {
      mutationStateFor(folderId).pendingRevisions.delete(revision);
      return;
    }
    const write: IProgressWrite = {
      folderId,
      kind: 'clear-track',
      trackId,
      previousProgress: previousProgress ? {...previousProgress} : undefined,
      revision,
      status: 'queued',
    };
    progressWrites.set(progressWriteKey(write), write);
    await persistProgressWrite(write, t('library.progressClearFailed'));
  }

  async function clearFolderProgress(folderId: string) {
    const previousFolderProgress = progressByFolder.value[folderId]
      ? {...progressByFolder.value[folderId]}
      : undefined;
    const revision = recordFolderClear(folderId);
    const nextProgress = {...progressByFolder.value};
    delete nextProgress[folderId];
    progressByFolder.value = nextProgress;
    const api = await getApi();
    if (!api) {
      mutationStateFor(folderId).pendingRevisions.delete(revision);
      return;
    }
    const write: IProgressWrite = {
      folderId,
      kind: 'clear-folder',
      previousFolderProgress,
      revision,
      status: 'queued',
    };
    progressWrites.set(progressWriteKey(write), write);
    await persistProgressWrite(write, t('library.progressClearFailed'));
  }

  async function retryProgressWrites() {
    const failedWrites = [...progressWrites.values()]
      .filter((write) => write.status === 'failed')
      .sort((left, right) => left.revision - right.revision);
    let allSucceeded = true;

    for (const failedWrite of failedWrites) {
      if (!isCurrentProgressWrite(failedWrite)) {
        discardProgressWrite(failedWrite);
        continue;
      }
      discardProgressWrite(failedWrite);
      try {
        if (failedWrite.kind === 'save' && failedWrite.trackId && failedWrite.progress) {
          await saveProgress(failedWrite.folderId, failedWrite.trackId, failedWrite.progress);
        } else if (failedWrite.kind === 'clear-track' && failedWrite.trackId) {
          await clearTrackProgress(failedWrite.folderId, failedWrite.trackId);
        } else if (failedWrite.kind === 'clear-folder') {
          await clearFolderProgress(failedWrite.folderId);
        }
      } catch {
        allSucceeded = false;
      }
    }

    if (allSucceeded && !hasFailedProgressWrites()) {
      progressError.value = '';
    }
    return allSucceeded;
  }

  async function toggleComplete(track: IMediaTrack) {
    const folder = playbackFolder.value;
    if (!folder || !playlistTracks(folder).some((candidate) => candidate.id === track.id)) {
      return;
    }
    const previous = trackProgress(track.folderId, track.id);
    try {
      await saveProgress(track.folderId, track.id, {
        position: previous?.position ?? 0,
        duration: previous?.duration || track.duration || 0,
        completed: !previous?.completed,
        updatedAt: Date.now(),
      });
    } catch {
      // saveProgress records the failure and still rejects for callers that can present a catch UI.
    }
  }

  function clearProgressError() {
    progressError.value = '';
  }

  function progressPercent(folder: IFolder) {
    const tracks = playlistTracks(folder);
    if (tracks.length === 0) {
      return 0;
    }
    const completedCount = tracks.filter((track) => trackProgress(track.folderId, track.id)?.completed).length;
    return Math.round((completedCount / tracks.length) * 100);
  }

  function showPlaylist(folder: IFolder) {
    const tracks = playlistTracks(folder);
    const shownFolder = openFolders.value.find((candidate) => candidate.id === folder.id);
    const selectedTrackId = selectedTrackByFolder.value[folder.id];
    openFolders.value = openFolders.value.map((candidate) => candidate.id === folder.id ? folder : candidate);
    if (!tracks.some((track) => track.id === selectedTrackId)) {
      // Removing the selected track selects the one that took its place, not the first track.
      const index = shownFolder ? playlistTracks(shownFolder).findIndex((track) => track.id === selectedTrackId) : -1;
      const nextTrack = tracks[Math.max(0, Math.min(index, tracks.length - 1))];
      selectedTrackByFolder.value = {...selectedTrackByFolder.value, [folder.id]: nextTrack?.id ?? ''};
    }
    recentFolders.value = recentFolders.value.map((recentFolder) => recentFolder.id === folder.id
      ? {...recentFolder, mediaCount: tracks.length, completedCount: Math.min(tracks.length, recentFolder.completedCount)}
      : recentFolder);
    return tracks.length;
  }

  // The edit shows at once, so quick successive edits build on each other; a failed save undoes it.
  async function savePlaylist(folderId: string, playlist: IPlaylist | null, addedTracks: IMediaTrack[]) {
    const folder = openFolders.value.find((candidate) => candidate.id === folderId);
    const api = await getApi();
    if (!folder || !api) {
      return;
    }
    const trackCount = showPlaylist({...folder, playlist, addedTracks});
    // Edits copy arrays out of reactive state, and Electron's bridge can't clone Vue proxies.
    const savedPlaylist = playlist && JSON.parse(JSON.stringify(playlist)) as IPlaylist;
    const write = playlistWriteQueue.then(() => api.savePlaylist({folderId, playlist: savedPlaylist, trackCount}));
    playlistWriteQueue = write.catch(() => undefined);
    try {
      await write;
    } catch (cause) {
      if (toRaw(openFolders.value.find((candidate) => candidate.id === folderId)?.playlist) === playlist) {
        showPlaylist(folder);
      }
      throw cause;
    }
  }

  return {
    recentFolders,
    openFolders,
    activeTab,
    currentFolder,
    currentTrack,
    playbackFolder,
    playbackTrack,
    loading,
    loadingMessage,
    error,
    progressError,
    load,
    openFolder,
    openRecentFolder,
    removeRecentFolder,
    refreshRecentFolders,
    selectTrack,
    closeFolder,
    setActiveTab,
    findResumeTrack,
    loadTrackProgress,
    progressFor,
    trackProgress,
    saveProgress,
    clearTrackProgress,
    clearFolderProgress,
    retryProgressWrites,
    toggleComplete,
    clearProgressError,
    progressPercent,
    savePlaylist,
  };
}
