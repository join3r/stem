import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { startCapture, stopCapture } from './dictation-capture';
import type {
  MailChange,
  FolderSettings,
  ServerUpgradeStatus,
  ActivitySnapshot,
  ApprovalResolvedPayload,
  ApiKeyProviderId,
  AuthProviderId,
  AuthUiEvent,
  BackendEventEnvelope,
  ChatQueueChanged,
  ChatPinInput,
  ChatPinPatch,
  ChatsSettings,
  DefaultsSettings,
  ConnectedFolderPatch,
  CustomEmbedModel,
  CustomInstructionsSettings,
  CustomRerankModel,
  EscapeAction,
  ExecApprovalArmed,
  ExecApprovalRequest,
  ExecDecision,
  ExecSettings,
  HarnessApprovalArmed,
  HarnessApprovalRequest,
  HarnessProgress,
  HarnessSettings,
  ChatFeatureSettings,
  InstructionsProposal,
  LiveTurn,
  LocalEmbedStatus,
  LocalProviderApi,
  LocalProviderId,
  LocalProviderPatch,
  LocalRerankStatus,
  FactRerankStatus,
  McpAdminProposal,
  McpHostLocalState,
  ManageIntent,
  ManageTabId,
  McpServerInput,
  McpServerStatus,
  MemoryModelSettings,
  MemoryRebuildStatus,
  MemoryCheckAction,
  WebSearchSettings,
  PartialRetrievalSettings,
  ReleaseNotesSettings,
  RetrievalStage,
  QuickChatAdopt,
  QuickChatFocus,
  QuickChatHandoff,
  QuickChatHandoffRequest,
  QuickChatPrompt,
  QuickChatSettings,
  QuickChatSessionStarted,
  QuickChatStatus,
  QuickChatTabs,
  QuickChatMini,
  MailComposeInput,
  Persona,
  Person,
  ScheduledTask,
  SkillProposal,
  SkillsMode,
  SkillsSettings,
  StartTurnInput,
  PrefetchTurnInput,
  StemApi,
  TaskNotifyPayload,
  TaskPromptPatch,
  TaskRunsAsPatch,
  TaskSchedulePatch,
  TasksSettings,
  TurnAttachment,
  MailSettings,
  ThemeSettings,
  ThemeState,
  UpdateStatus,
  MenuCommand,
  UpdatesSettings,
  RecorderState,
  DictationUpdate,
  RecordingDraft
} from '../shared/types';
import { parseTimeLocaleArgs } from '../shared/time-locale';
import type { ShareOptions, ShareSource } from '../shared/share';

const api: StemApi = {
  // Sandboxed preloads still see process.platform; exotic platforms never ship.
  platform: process.platform as StemApi['platform'],
  timeLocale: parseTimeLocaleArgs(process.argv),
  rendererReady: () => ipcRenderer.send('renderer:ready'),
  runtimeStatus: () => ipcRenderer.invoke('runtime:status'),
  login: () => ipcRenderer.invoke('runtime:login'),
  providerLogin: (provider: AuthProviderId) => ipcRenderer.invoke('auth:providerLogin', provider),
  providerLoginRespond: (requestId: string, value: string) =>
    ipcRenderer.invoke('auth:respond', requestId, value),
  providerLoginCancel: () => ipcRenderer.invoke('auth:cancel'),
  setApiKey: (provider: ApiKeyProviderId, key: string) => ipcRenderer.invoke('auth:setApiKey', provider, key),
  updateLocalProvider: (id: LocalProviderId, patch: LocalProviderPatch) =>
    ipcRenderer.invoke('providers:updateLocal', id, patch),
  testLocalProvider: (
    id: LocalProviderId,
    baseUrl: string,
    apiKey?: string,
    api?: LocalProviderApi,
    deviceId?: string | null
  ) => ipcRenderer.invoke('providers:testLocal', id, baseUrl, apiKey, api, deviceId),
  localProviderHealth: () => ipcRenderer.invoke('providers:localHealth'),
  refreshLocalProviders: () => ipcRenderer.invoke('providers:refreshLocal'),
  disconnectProvider: (providerId: string) => ipcRenderer.invoke('providers:disconnect', providerId),
  checkAuth: (provider: string) => ipcRenderer.invoke('auth:check', provider),
  completeOnboarding: () => ipcRenderer.invoke('auth:completeOnboarding'),
  onAuthEvent: (listener: (event: AuthUiEvent) => void) => {
    const handler = (_e: unknown, event: AuthUiEvent) => listener(event);
    ipcRenderer.on('auth:event', handler);
    return () => ipcRenderer.removeListener('auth:event', handler);
  },
  startTurn: (input: StartTurnInput) => ipcRenderer.invoke('backend:startTurn', input),
  prefetchTurn: (input: PrefetchTurnInput) => ipcRenderer.invoke('backend:prefetchTurn', input),
  enqueueChatMessage: (input: StartTurnInput) => ipcRenderer.invoke('chats:enqueue', input),
  listChatQueue: (threadId?: string | null) => ipcRenderer.invoke('chats:queueList', threadId ?? null),
  updateQueuedMessage: (id: string, text: string) => ipcRenderer.invoke('chats:queueUpdate', id, text),
  removeQueuedMessage: (id: string) => ipcRenderer.invoke('chats:queueRemove', id),
  steerQueuedMessage: (id: string) => ipcRenderer.invoke('chats:queueSteer', id),
  takeChatQueue: (threadId: string) => ipcRenderer.invoke('chats:queueTake', threadId),
  sendChatQueue: (threadId: string) => ipcRenderer.invoke('chats:queueSend', threadId),
  onChatQueueChanged: (listener: (change: ChatQueueChanged) => void) => {
    const handler = (_e: unknown, change: ChatQueueChanged) => listener(change);
    ipcRenderer.on('chats:queueChanged', handler);
    return () => ipcRenderer.removeListener('chats:queueChanged', handler);
  },
  serverChannels: () => ipcRenderer.invoke('client:serverChannels'),
  interruptTurn: (turnId: string) => ipcRenderer.invoke('backend:interruptTurn', turnId),
  newConversation: () => ipcRenderer.invoke('backend:newConversation'),
  openFiles: () => ipcRenderer.invoke('dialog:openFiles'),
  openLink: (url: string) => ipcRenderer.invoke('link:open', url),
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
  listModels: () => ipcRenderer.invoke('backend:listModels'),
  onBackendEvent: (listener: (event: BackendEventEnvelope) => void) => {
    const handler = (_e: unknown, event: BackendEventEnvelope) => listener(event);
    ipcRenderer.on('backend:event', handler);
    return () => ipcRenderer.removeListener('backend:event', handler);
  },

  listSkills: () => ipcRenderer.invoke('skills:list'),
  setSkillEnabled: (slug: string, enabled: boolean) => ipcRenderer.invoke('skills:setEnabled', slug, enabled),
  removeSkill: (slug: string) => ipcRenderer.invoke('skills:remove', slug),
  setSkillRecurrence: (slug: string, recurs: string) => ipcRenderer.invoke('skills:setRecurrence', slug, recurs),
  listSkillVersions: (slug: string) => ipcRenderer.invoke('skills:versions', slug),
  restoreSkillVersion: (slug: string, version: number) => ipcRenderer.invoke('skills:restore', slug, version),
  curateSkills: () => ipcRenderer.invoke('skills:curate'),
  learnFromChat: (threadId: string, focus?: string) => ipcRenderer.invoke('skills:learn', threadId, focus),
  skillsResetStatus: () => ipcRenderer.invoke('skills:resetStatus'),
  resetSkills: (exportFirst: boolean, mode: SkillsMode) => ipcRenderer.invoke('skills:reset', exportFirst, mode),
  onSkillsChanged: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on('skills:changed', handler);
    return () => ipcRenderer.removeListener('skills:changed', handler);
  },

  listFiles: () => ipcRenderer.invoke('files:list'),
  addFiles: (paths: string[], subdir?: string) => ipcRenderer.invoke('files:add', paths, subdir),
  removeFile: (rel: string) => ipcRenderer.invoke('files:remove', rel),
  createFilesSubdir: (name: string) => ipcRenderer.invoke('files:mkdir', name),
  removeFilesSubdir: (name: string) => ipcRenderer.invoke('files:rmdir', name),
  revealFiles: (rel?: string) => ipcRenderer.invoke('files:reveal', rel),
  downloadFile: (rel: string) => ipcRenderer.invoke('files:download', rel),
  openFilesItem: (rel: string) => ipcRenderer.invoke('files:open', rel),
  openScratchItem: (threadId: string, rel: string) => ipcRenderer.invoke('scratch:open', threadId, rel),
  previewImage: (path: string) => ipcRenderer.invoke('files:preview', path),
  previewImageData: (dataBase64: string, mime?: string, name?: string) =>
    ipcRenderer.invoke('files:previewData', dataBase64, mime, name),

  listConnectedFolders: () => ipcRenderer.invoke('cfolders:list'),
  addConnectedFolders: (paths: string[]) => ipcRenderer.invoke('cfolders:add', paths),
  updateConnectedFolder: (id: string, patch: ConnectedFolderPatch) =>
    ipcRenderer.invoke('cfolders:update', id, patch),
  removeConnectedFolder: (id: string) => ipcRenderer.invoke('cfolders:remove', id),
  forgetConnectedFolderFacts: (id: string) => ipcRenderer.invoke('cfolders:forgetFacts', id),
  folderIndexStatus: () => ipcRenderer.invoke('cfolders:indexStatus'),
  revealConnectedFolder: (id: string) => ipcRenderer.invoke('cfolders:reveal', id),
  openWorkspaceFolder: () => ipcRenderer.invoke('cfolders:revealWorkspace'),
  pickDirectory: () => ipcRenderer.invoke('dialog:openDirectory'),
  suggestFolderSettings: async (target: { folderId: string } | { path: string; local?: boolean; note?: string }) =>
    'path' in target && target.local
      ? ipcRenderer.invoke('cfolders:suggest', {
          sample: await ipcRenderer.invoke('cfolders:sampleLocal', target.path),
          note: target.note
        })
      : ipcRenderer.invoke('cfolders:suggest', target),
  browseServerFolders: (path?: string) => ipcRenderer.invoke('cfolders:browse', path),
  addClientFolders: (paths: string[]) => ipcRenderer.invoke('mirror:addLocal', paths),
  prepareClaudeCodeFolder: () => ipcRenderer.invoke('claude:prepareLocal'),
  mirrorLocalState: () => ipcRenderer.invoke('mirror:localState'),
  mirrorSkippedFiles: (id: string) => ipcRenderer.invoke('cfolders:skipped', id),

  listTasks: () => ipcRenderer.invoke('tasks:list'),
  setTaskEnabled: (id: string, enabled: boolean) => ipcRenderer.invoke('tasks:setEnabled', id, enabled),
  runTaskNow: (id: string) => ipcRenderer.invoke('tasks:runNow', id),
  deleteTask: (id: string) => ipcRenderer.invoke('tasks:delete', id),
  updateTaskSchedule: (id: string, patch: TaskSchedulePatch) =>
    ipcRenderer.invoke('tasks:updateSchedule', id, patch),
  updateTaskPrompt: (id: string, patch: TaskPromptPatch) =>
    ipcRenderer.invoke('tasks:updatePrompt', id, patch),
  updateTaskRunsAs: (id: string, patch: TaskRunsAsPatch) =>
    ipcRenderer.invoke('tasks:updateRunsAs', id, patch),
  revertTaskRewrite: (id: string) => ipcRenderer.invoke('tasks:revertRewrite', id),
  onTasksChanged: (listener: (tasks: ScheduledTask[]) => void) => {
    const handler = (_e: unknown, tasks: ScheduledTask[]) => listener(tasks);
    ipcRenderer.on('tasks:changed', handler);
    return () => ipcRenderer.removeListener('tasks:changed', handler);
  },
  onTaskNotify: (listener: (payload: TaskNotifyPayload) => void) => {
    const handler = (_e: unknown, payload: TaskNotifyPayload) => listener(payload);
    ipcRenderer.on('tasks:notify', handler);
    return () => ipcRenderer.removeListener('tasks:notify', handler);
  },

  listMcpServers: () => ipcRenderer.invoke('mcp:list'),
  getMcpStatus: () => ipcRenderer.invoke('mcp:status'),
  addMcpServer: (input: McpServerInput) => ipcRenderer.invoke('mcp:add', input),
  getMcpServer: (name: string) => ipcRenderer.invoke('mcp:get', name),
  updateMcpServer: (input: McpServerInput) => ipcRenderer.invoke('mcp:update', input),
  removeMcpServer: (name: string) => ipcRenderer.invoke('mcp:remove', name),
  setMcpServerEnabled: (name: string, enabled: boolean) =>
    ipcRenderer.invoke('mcp:setEnabled', name, enabled),
  setMcpServerLocation: (name: string, deviceId: string | null) =>
    ipcRenderer.invoke('mcp:setLocation', name, deviceId),
  setMcpServerApps: (name: string, apps: string[] | null) => ipcRenderer.invoke('mcp:setApps', name, apps),
  // The address only when there is one: a server older than it refuses a third argument.
  mcpServersForApp: (app: string, bundleId: string | null, url?: string | null) =>
    url ? ipcRenderer.invoke('mcp:forApp', app, bundleId, url) : ipcRenderer.invoke('mcp:forApp', app, bundleId),
  mcpWindowSuggestion: (app: string, bundleId: string | null, url?: string | null) =>
    ipcRenderer.invoke('mcp:windowSuggestion', app, bundleId, url ?? null),
  loginMcpServer: (name: string) => ipcRenderer.invoke('mcp:login', name),
  restartRuntime: () => ipcRenderer.invoke('runtime:restart'),

  mcpHostState: () => ipcRenderer.invoke('mcpHost:localState'),
  approveMcpHostServer: (name: string, fingerprint: string) =>
    ipcRenderer.invoke('mcpHost:approve', name, fingerprint),
  rejectMcpHostServer: (name: string) => ipcRenderer.invoke('mcpHost:reject', name),
  testMcpHostServer: (name: string) => ipcRenderer.invoke('mcpHost:test', name),
  refreshMcpHost: () => ipcRenderer.invoke('mcpHost:refresh'),
  onMcpHostChanged: (listener: (state: McpHostLocalState) => void) => {
    const handler = (_e: unknown, state: McpHostLocalState) => listener(state);
    ipcRenderer.on('mcpHost:changed', handler);
    return () => ipcRenderer.removeListener('mcpHost:changed', handler);
  },
  execHostState: () => ipcRenderer.invoke('execHost:localState'),
  setExecHostEnabled: (enabled: boolean) => ipcRenderer.invoke('execHost:setEnabled', enabled),
  harnessHostState: () => ipcRenderer.invoke('harnessHost:localState'),
  setHarnessHostEnabled: (enabled: boolean) => ipcRenderer.invoke('harnessHost:setEnabled', enabled),
  computerHostState: () => ipcRenderer.invoke('computerHost:localState'),
  setComputerHostEnabled: (enabled: boolean) => ipcRenderer.invoke('computerHost:setEnabled', enabled),
  requestComputerAccess: () => ipcRenderer.invoke('computerHost:requestAccess'),
  recorderState: () => ipcRenderer.invoke('recorder:state'),
  recorderAccess: () => ipcRenderer.invoke('recorder:access'),
  startRecording: (threadId: string, draftId?: string | null) => ipcRenderer.invoke('recorder:start', threadId, draftId ?? null),
  stopRecording: () => ipcRenderer.invoke('recorder:stop'),
  pauseRecording: () => ipcRenderer.invoke('recorder:pause'),
  cancelRecording: () => ipcRenderer.invoke('recorder:cancel'),
  onRecorderState: (listener: (state: RecorderState) => void) => {
    const handler = (_e: unknown, state: RecorderState) => listener(state);
    ipcRenderer.on('recorder:state', handler);
    return () => ipcRenderer.removeListener('recorder:state', handler);
  },
  onRecorderOpenSheet: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on('recorder:openSheet', handler);
    return () => ipcRenderer.removeListener('recorder:openSheet', handler);
  },
  dictationLanguages: () => ipcRenderer.invoke('dictation:languages'),
  // Off a Mac the microphone is captured here and streamed to Whisper in the
  // main process. Start is sent first, so the session exists before the
  // first block of audio arrives; what is said while the model loads is kept.
  startDictation: async (locale: string | null, model?: 'fast' | 'accurate'): Promise<{ session: number; locale: string }> => {
    if (process.platform === 'darwin') return ipcRenderer.invoke('dictation:start', locale);
    const started = ipcRenderer.invoke('dictation:start', locale, model ?? 'fast') as Promise<{ session: number; locale: string }>;
    try {
      await startCapture((samples) => void ipcRenderer.invoke('dictation:audio', samples).catch(() => undefined));
    } catch (e) {
      started.catch(() => undefined);
      await ipcRenderer.invoke('dictation:cancel');
      throw e;
    }
    try {
      return await started;
    } catch (e) {
      stopCapture();
      throw e;
    }
  },
  stopDictation: () => {
    stopCapture();
    return ipcRenderer.invoke('dictation:stop');
  },
  cancelDictation: () => {
    stopCapture();
    return ipcRenderer.invoke('dictation:cancel');
  },
  onDictationUpdate: (listener: (update: DictationUpdate) => void) => {
    const handler = (_e: unknown, update: DictationUpdate) => listener(update);
    ipcRenderer.on('dictation:update', handler);
    return () => ipcRenderer.removeListener('dictation:update', handler);
  },
  recordingDrafts: (threadId: string) => ipcRenderer.invoke('skills:recordDrafts', threadId),
  saveRecordingDraft: (draftId: string, edited?: { name: string; description: string; body: string } | null) =>
    ipcRenderer.invoke('skills:recordSave', draftId, edited ?? null),
  discardRecordingDraft: (draftId: string) => ipcRenderer.invoke('skills:recordDiscard', draftId),
  answerRecordingDraft: (draftId: string, answers: { question: string; answer: string }[]) =>
    ipcRenderer.invoke('skills:recordAnswer', draftId, answers),
  updateDraftFromPractice: (draftId: string) => ipcRenderer.invoke('skills:recordPractice', draftId),
  notePracticeTakeover: (draftId: string, why: 'stuck' | 'unwanted' | 'other' | null, note: string | null) =>
    ipcRenderer.invoke('skills:recordPracticeNote', draftId, why, note),
  onRecordingDraft: (listener: (draft: RecordingDraft) => void) => {
    const handler = (_e: unknown, draft: RecordingDraft) => listener(draft);
    ipcRenderer.on('skills:recordDraft', handler);
    return () => ipcRenderer.removeListener('skills:recordDraft', handler);
  },
  browserHostState: () => ipcRenderer.invoke('browserHost:localState'),
  setBrowserHostEnabled: (enabled: boolean) => ipcRenderer.invoke('browserHost:setEnabled', enabled),
  chooseBrowser: (id: string) => ipcRenderer.invoke('browserHost:choose', id),
  renameBrowser: (id: string, name: string) => ipcRenderer.invoke('browserHost:rename', id, name),
  forgetBrowser: (id: string) => ipcRenderer.invoke('browserHost:forget', id),
  setUpBrowserControl: () => ipcRenderer.invoke('browserHost:setUp'),
  openBrowserExtensionsPage: (browserId?: string) => ipcRenderer.invoke('browserHost:openExtensions', browserId),
  onMcpAdminApproval: (listener: (proposal: McpAdminProposal) => void) => {
    const handler = (_e: unknown, proposal: McpAdminProposal) => listener(proposal);
    ipcRenderer.on('mcp:adminApproval', handler);
    return () => ipcRenderer.removeListener('mcp:adminApproval', handler);
  },
  onMcpAdminApprovalResolved: (listener: (payload: ApprovalResolvedPayload) => void) => {
    const handler = (_e: unknown, payload: ApprovalResolvedPayload) => listener(payload);
    ipcRenderer.on('mcp:adminApprovalResolved', handler);
    return () => ipcRenderer.removeListener('mcp:adminApprovalResolved', handler);
  },
  respondMcpAdminApproval: (id: number | string, accept: boolean) =>
    ipcRenderer.invoke('mcp:adminDecision', id, accept),
  onInstructionsApproval: (listener: (proposal: InstructionsProposal) => void) => {
    const handler = (_e: unknown, proposal: InstructionsProposal) => listener(proposal);
    ipcRenderer.on('instructions:approvalRequest', handler);
    return () => ipcRenderer.removeListener('instructions:approvalRequest', handler);
  },
  onInstructionsApprovalResolved: (listener: (payload: ApprovalResolvedPayload) => void) => {
    const handler = (_e: unknown, payload: ApprovalResolvedPayload) => listener(payload);
    ipcRenderer.on('instructions:approvalResolved', handler);
    return () => ipcRenderer.removeListener('instructions:approvalResolved', handler);
  },
  respondInstructionsApproval: (id: number | string, accept: boolean, surface: 'main' | 'quickChat', text: string) =>
    ipcRenderer.invoke('instructions:resolveApproval', id, accept, surface, text),
  onSkillApproval: (listener: (proposal: SkillProposal) => void) => {
    const handler = (_e: unknown, proposal: SkillProposal) => listener(proposal);
    ipcRenderer.on('skills:approvalRequest', handler);
    return () => ipcRenderer.removeListener('skills:approvalRequest', handler);
  },
  onSkillApprovalResolved: (listener: (payload: ApprovalResolvedPayload) => void) => {
    const handler = (_e: unknown, payload: ApprovalResolvedPayload) => listener(payload);
    ipcRenderer.on('skills:approvalResolved', handler);
    return () => ipcRenderer.removeListener('skills:approvalResolved', handler);
  },
  respondSkillApproval: (id: number | string, accept: boolean, skill: { name: string; description: string; body: string }) =>
    ipcRenderer.invoke('skills:resolveApproval', id, accept, skill),
  updateExecSettings: (patch: Partial<ExecSettings>) => ipcRenderer.invoke('settings:updateExec', patch),
  updateHarnessSettings: (patch: Partial<HarnessSettings>) => ipcRenderer.invoke('settings:updateHarness', patch),
  updateChatFeatureSettings: (patch: Partial<ChatFeatureSettings>) =>
    ipcRenderer.invoke('settings:updateChatFeatures', patch),
  listHarnessModels: (input?: { agent?: string; host?: string }) => ipcRenderer.invoke('harness:listModels', input),
  onExecApproval: (listener: (request: ExecApprovalRequest) => void) => {
    const handler = (_e: unknown, request: ExecApprovalRequest) => listener(request);
    ipcRenderer.on('exec:approvalRequest', handler);
    return () => ipcRenderer.removeListener('exec:approvalRequest', handler);
  },
  onExecApprovalResolved: (listener: (payload: ApprovalResolvedPayload) => void) => {
    const handler = (_e: unknown, payload: ApprovalResolvedPayload) => listener(payload);
    ipcRenderer.on('exec:approvalResolved', handler);
    return () => ipcRenderer.removeListener('exec:approvalResolved', handler);
  },
  onExecApprovalArmed: (listener: (payload: ExecApprovalArmed) => void) => {
    const handler = (_e: unknown, payload: ExecApprovalArmed) => listener(payload);
    ipcRenderer.on('exec:approvalArmed', handler);
    return () => ipcRenderer.removeListener('exec:approvalArmed', handler);
  },
  respondExecApproval: (id: string, decision: ExecDecision) =>
    ipcRenderer.invoke('exec:resolveApproval', id, decision),
  onHarnessApproval: (listener: (request: HarnessApprovalRequest) => void) => {
    const handler = (_e: unknown, request: HarnessApprovalRequest) => listener(request);
    ipcRenderer.on('harness:approvalRequest', handler);
    return () => ipcRenderer.removeListener('harness:approvalRequest', handler);
  },
  onHarnessApprovalResolved: (listener: (payload: ApprovalResolvedPayload) => void) => {
    const handler = (_e: unknown, payload: ApprovalResolvedPayload) => listener(payload);
    ipcRenderer.on('harness:approvalResolved', handler);
    return () => ipcRenderer.removeListener('harness:approvalResolved', handler);
  },
  onHarnessApprovalArmed: (listener: (payload: HarnessApprovalArmed) => void) => {
    const handler = (_e: unknown, payload: HarnessApprovalArmed) => listener(payload);
    ipcRenderer.on('harness:approvalArmed', handler);
    return () => ipcRenderer.removeListener('harness:approvalArmed', handler);
  },
  respondHarnessApproval: (id: string, optionId: string) =>
    ipcRenderer.invoke('harness:resolveApproval', id, optionId),
  onHarnessProgress: (listener: (update: HarnessProgress) => void) => {
    const handler = (_e: unknown, update: HarnessProgress) => listener(update);
    ipcRenderer.on('harness:progress', handler);
    return () => ipcRenderer.removeListener('harness:progress', handler);
  },
  execHostShellInfo: () => ipcRenderer.invoke('exec:hostShellInfo'),
  importModels: (dir: string) => ipcRenderer.invoke('models:import', dir),
  importCustomModel: (dir: string, stage: 'embed' | 'rerank', model: CustomEmbedModel | CustomRerankModel) =>
    ipcRenderer.invoke('models:importCustom', dir, stage, model),
  saveCustomModel: (stage: 'embed' | 'rerank', model: CustomEmbedModel | CustomRerankModel) =>
    ipcRenderer.invoke('models:saveCustom', stage, model),
  removeCustomModel: (stage: 'embed' | 'rerank', id: string) =>
    ipcRenderer.invoke('models:removeCustom', stage, id),
  getScratchUsage: () => ipcRenderer.invoke('exec:scratchUsage'),
  clearScratch: (key: string) => ipcRenderer.invoke('exec:clearScratch', key),
  onMcpChanged: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on('mcp:changed', handler);
    return () => ipcRenderer.removeListener('mcp:changed', handler);
  },
  onMcpStatus: (listener: (status: Record<string, McpServerStatus>) => void) => {
    const handler = (_e: unknown, status: Record<string, McpServerStatus>) => listener(status);
    ipcRenderer.on('mcp:status', handler);
    return () => ipcRenderer.removeListener('mcp:status', handler);
  },

  getMemorySettings: () => ipcRenderer.invoke('memory:get'),
  setMemoryEnabled: (enabled: boolean) => ipcRenderer.invoke('memory:setEnabled', enabled),
  readMemory: () => ipcRenderer.invoke('memory:read'),
  getActiveFacts: (threadId: string | null) => ipcRenderer.invoke('memory:activeFacts', threadId),
  previewFacts: (text: string) => ipcRenderer.invoke('memory:previewFacts', text),
  addMemoryNote: (text: string, attachments?: TurnAttachment[]) =>
    ipcRenderer.invoke('memory:addNote', text, attachments?.length ? attachments : undefined),
  forgetMemory: (id: number) => ipcRenderer.invoke('memory:forget', id),
  setFactPinned: (id: number, pinned: boolean) => ipcRenderer.invoke('memory:setPinned', id, pinned),
  confirmFact: (id: number) => ipcRenderer.invoke('memory:confirmFact', id),
  getFactDetails: (id: number) => ipcRenderer.invoke('memory:factDetails', id),
  getMemoryConflicts: () => ipcRenderer.invoke('memory:conflicts'),
  getAutoResolvedConflicts: () => ipcRenderer.invoke('memory:autoResolvedConflicts'),
  resolveMemoryConflict: (id: number, resolution) => ipcRenderer.invoke('memory:resolveConflict', id, resolution),
  restoreSupersededFact: (id: number) => ipcRenderer.invoke('memory:restoreFact', id),
  getMemoryRebuildStatus: () => ipcRenderer.invoke('memory:rebuildStatus'),
  startMemoryRebuild: () => ipcRenderer.invoke('memory:startRebuild'),
  pauseMemoryRebuild: () => ipcRenderer.invoke('memory:pauseRebuild'),
  resumeMemoryRebuild: () => ipcRenderer.invoke('memory:resumeRebuild'),
  onMemoryRebuildStatus: (listener: (status: MemoryRebuildStatus) => void) => {
    const handler = (_e: unknown, status: MemoryRebuildStatus): void => listener(status);
    ipcRenderer.on('memory:rebuildStatus', handler);
    return () => ipcRenderer.removeListener('memory:rebuildStatus', handler);
  },
  resetFactsMemory: () => ipcRenderer.invoke('memory:resetFacts'),
  resetEpisodicMemory: () => ipcRenderer.invoke('memory:resetEpisodic'),
  consolidateMemory: () => ipcRenderer.invoke('memory:consolidate'),
  getUserProfile: () => ipcRenderer.invoke('memory:profile'),
  saveUserProfile: (text: string) => ipcRenderer.invoke('memory:profileSave', text),
  setUserProfileEnabled: (enabled: boolean) => ipcRenderer.invoke('memory:profileSetEnabled', enabled),
  rewriteUserProfile: () => ipcRenderer.invoke('memory:profileRewrite'),
  onUserProfileChanged: (listener: () => void) => {
    const handler = (): void => listener();
    ipcRenderer.on('memory:profileChanged', handler);
    return () => ipcRenderer.removeListener('memory:profileChanged', handler);
  },
  startMemoryCheck: () => ipcRenderer.invoke('memory:checkStart'),
  memoryCheckJob: () => ipcRenderer.invoke('memory:checkJob'),
  memoryCheckState: (checkId: string) => ipcRenderer.invoke('memory:checkState', checkId),
  actOnMemoryCheckChange: (checkId: string, changeId: string, action: MemoryCheckAction) =>
    ipcRenderer.invoke('memory:checkAct', checkId, changeId, action),
  onMemoryCheckChanged: (listener: (checkId: string) => void) => {
    const handler = (_e: unknown, payload: { checkId: string }): void => listener(payload.checkId);
    ipcRenderer.on('memory:checkChanged', handler);
    return () => ipcRenderer.removeListener('memory:checkChanged', handler);
  },
  getEpisodicStats: () => ipcRenderer.invoke('memory:episodicStats'),
  getThreadSummaries: () => ipcRenderer.invoke('memory:summaries'),
  deleteThreadSummary: (id: number) => ipcRenderer.invoke('memory:deleteSummary', id),
  setEpisodicLimit: (bytes: number) => ipcRenderer.invoke('memory:setEpisodicLimit', bytes),
  setTidyThreshold: (n: number) => ipcRenderer.invoke('memory:setTidyThreshold', n),
  setMaxRelevantFacts: (n: number) => ipcRenderer.invoke('memory:setMaxRelevantFacts', n),

  listChats: () => ipcRenderer.invoke('chats:list'),
  searchChatsFast: (query: string) => ipcRenderer.invoke('chats:searchFast', query),
  searchChats: (query: string) => ipcRenderer.invoke('chats:search', query),
  openChat: (threadId: string) => ipcRenderer.invoke('chats:open', threadId),
  readChatHistory: (threadId: string) => ipcRenderer.invoke('chats:history', threadId),
  cachedChat: (threadId: string) => ipcRenderer.invoke('chats:cached', threadId),
  getChatImage: (threadId: string, imageId: string) => ipcRenderer.invoke('chats:image', threadId, imageId),
  getChatAudio: (threadId: string, audioId: string) => ipcRenderer.invoke('chats:audio', threadId, audioId),
  saveAudioToDownloads: (dataUrl: string, name: string) => ipcRenderer.invoke('audio:saveToDownloads', dataUrl, name),
  saveImageToDownloads: (dataUrl: string, name: string) => ipcRenderer.invoke('image:saveToDownloads', dataUrl, name),
  copyImage: (dataUrl: string) => ipcRenderer.invoke('image:copy', dataUrl),
  rollbackToTurn: (threadId: string, turnId: string) =>
    ipcRenderer.invoke('chats:rollbackToTurn', threadId, turnId),
  forkThread: (threadId: string, turnId: string) => ipcRenderer.invoke('chats:forkThread', threadId, turnId),
  compactChat: (threadId: string, instructions?: string) => ipcRenderer.invoke('chats:compact', threadId, instructions),
  voiceConnect: (offerSdp: string) => ipcRenderer.invoke('voice:connect', offerSdp),
  voiceCheck: () => ipcRenderer.invoke('voice:check'),
  chatgptPlanUsage: () => ipcRenderer.invoke('providers:chatgptUsage'),
  listPins: (threadId: string) => ipcRenderer.invoke('pins:list', threadId),
  addPin: (threadId: string, input: ChatPinInput) => ipcRenderer.invoke('pins:add', threadId, input),
  updatePin: (threadId: string, pinId: string, patch: ChatPinPatch) =>
    ipcRenderer.invoke('pins:update', threadId, pinId, patch),
  removePin: (threadId: string, pinId: string) => ipcRenderer.invoke('pins:remove', threadId, pinId),
  reorderPins: (threadId: string, pinIds: string[]) => ipcRenderer.invoke('pins:reorder', threadId, pinIds),
  shareStatus: () => ipcRenderer.invoke('share:status'),
  previewShare: (source: ShareSource, opts?: ShareOptions) => ipcRenderer.invoke('share:preview', source, opts),
  createShare: (source: ShareSource, opts?: ShareOptions) => ipcRenderer.invoke('share:create', source, opts),
  listShares: () => ipcRenderer.invoke('share:list'),
  revokeShare: (id: string) => ipcRenderer.invoke('share:revoke', id),
  renameChat: (threadId: string, name: string) => ipcRenderer.invoke('chats:rename', threadId, name),
  deleteChat: (threadId: string) => ipcRenderer.invoke('chats:delete', threadId),
  createFolder: (name: string, parentId: string | null, settings?: Omit<FolderSettings, 'name'>) =>
    ipcRenderer.invoke('folders:create', name, parentId, settings ?? null),
  renameFolder: (folderId: string, name: string) => ipcRenderer.invoke('folders:rename', folderId, name),
  updateFolder: (folderId: string, settings: FolderSettings) => ipcRenderer.invoke('folders:update', folderId, settings),
  includeOldChats: (folderId: string) => ipcRenderer.invoke('folders:includeOldChats', folderId),
  deleteFolder: (folderId: string) => ipcRenderer.invoke('folders:delete', folderId),
  moveFolder: (folderId: string, parentId: string | null) => ipcRenderer.invoke('folders:move', folderId, parentId),
  setChatFolder: (threadId: string, folderId: string | null) =>
    ipcRenderer.invoke('chats:setFolder', threadId, folderId),
  setChatFormat: (threadId: string, format: 'md' | 'mdx') => ipcRenderer.invoke('chats:setFormat', threadId, format),
  adoptPlainFormat: () => ipcRenderer.invoke('chats:adoptPlainFormat'),
  sourceFavicon: (host: string) => ipcRenderer.invoke('sources:favicon', host),
  getRemoteImage: (threadId: string, url: string) => ipcRenderer.invoke('chats:remoteImage', threadId, url),

  listPersonas: () => ipcRenderer.invoke('personas:list'),
  listCodingAgents: () => ipcRenderer.invoke('personas:agents'),
  savePersona: (persona: Persona) => ipcRenderer.invoke('personas:save', persona),
  deletePersona: (id: string) => ipcRenderer.invoke('personas:delete', id),
  listPersonaNotes: (personaId: string) => ipcRenderer.invoke('personas:notes:list', personaId),
  savePersonaNote: (personaId: string, note: { id?: string; title?: string; body: string }) =>
    ipcRenderer.invoke('personas:notes:save', personaId, note),
  deletePersonaNote: (personaId: string, noteId: string) =>
    ipcRenderer.invoke('personas:notes:delete', personaId, noteId),
  consolidatePersonaNotes: (personaId: string) =>
    ipcRenderer.invoke('personas:notes:consolidate', personaId),

  listPeople: () => ipcRenderer.invoke('people:list'),
  savePerson: (person: Person) => ipcRenderer.invoke('people:save', person),
  deletePerson: (id: string) => ipcRenderer.invoke('people:delete', id),
  personFacts: (id: string) => ipcRenderer.invoke('people:facts', id),
  suggestPeople: () => ipcRenderer.invoke('people:suggest'),
  onPeopleChanged: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on('people:changed', handler);
    return () => ipcRenderer.removeListener('people:changed', handler);
  },

  listMail: () => ipcRenderer.invoke('mail:list'),
  listMailConversations: (conversationIds: string[]) => ipcRenderer.invoke('mail:conversations', conversationIds),
  getMailWork: (conversationId: string) => ipcRenderer.invoke('mail:work', conversationId),
  onMailWorkChanged: (listener: (event: { conversationId: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, value: { conversationId: string }) => listener(value);
    ipcRenderer.on('mail:workChanged', handler);
    return () => ipcRenderer.removeListener('mail:workChanged', handler);
  },
  composeMail: (input: MailComposeInput) => ipcRenderer.invoke('mail:compose', input),
  stageAttachment: (att: TurnAttachment) => ipcRenderer.invoke('attachments:stage', att),
  discardStagedAttachment: (att: TurnAttachment) => ipcRenderer.invoke('attachments:discard', att),
  stageQuickChatPicture: (att: TurnAttachment) => ipcRenderer.invoke('quickchat:stagePicture', att),
  cancelQuickChatStart: (turnId: string): Promise<boolean> => ipcRenderer.invoke('quickchat:cancelStart', turnId),
  // The third argument rides only when there is something in it: a server
  // predating it rejects a 3-arg call outright, and a plain reply must keep
  // working across that skew.
  replyMail: (conversationId: string, body: string, attachments?: TurnAttachment[]) =>
    attachments?.length
      ? ipcRenderer.invoke('mail:reply', conversationId, body, attachments)
      : ipcRenderer.invoke('mail:reply', conversationId, body),
  addMailParticipant: (conversationId: string, personaId: string) =>
    ipcRenderer.invoke('mail:addParticipant', conversationId, personaId),
  setMailParticipants: (conversationId: string, personaIds: string[]) =>
    ipcRenderer.invoke('mail:setParticipants', conversationId, personaIds),
  stopMail: (conversationId: string) => ipcRenderer.invoke('mail:stop', conversationId),
  // The edited draft body rides only for a send draft (older servers reject a 3rd arg).
  resolveMailApproval: (itemId: string, decision: 'allow' | 'deny', body?: string) =>
    body !== undefined
      ? ipcRenderer.invoke('mail:resolveApproval', itemId, decision, body)
      : ipcRenderer.invoke('mail:resolveApproval', itemId, decision),
  composeExternalMail: (input: { to: string; subject?: string; body: string; self?: string; attachments?: TurnAttachment[] }) =>
    ipcRenderer.invoke('mail:composeExternal', input),
  releaseMail: (conversationId: string, itemId: string) => ipcRenderer.invoke('mail:release', conversationId, itemId),
  draftExternalMail: (conversationId: string, personaId: string, instructions?: string, release?: boolean) =>
    ipcRenderer.invoke('mail:draftExternal', conversationId, personaId, instructions ?? '', release === true),
  resendExternalMail: (conversationId: string, itemId: string) => ipcRenderer.invoke('mail:resendExternal', conversationId, itemId),
  interStemLookup: (address: string) => ipcRenderer.invoke('interstem:lookup', address),
  interStemContactMemory: (address: string) => ipcRenderer.invoke('interstem:contactMemory', address),
  interStemForgetContact: (address: string) => ipcRenderer.invoke('interstem:forgetContact', address),
  interStemSetContact: (address: string, patch: { name?: string | null; autoDraft?: boolean }) =>
    ipcRenderer.invoke('interstem:setContact', address, patch),
  interStemStatus: () => ipcRenderer.invoke('interstem:status'),
  interStemAddAddress: (address: string) => ipcRenderer.invoke('interstem:addAddress', address),
  interStemVerifyAddress: (address: string, code: string) => ipcRenderer.invoke('interstem:verifyAddress', address, code),
  interStemCheckLink: (address: string) => ipcRenderer.invoke('interstem:checkLink', address),
  interStemRemoveAddress: (address: string) => ipcRenderer.invoke('interstem:removeAddress', address),
  interStemSetUnlisted: (unlisted: boolean) => ipcRenderer.invoke('interstem:setUnlisted', unlisted),
  interStemContact: (op: 'accept' | 'block' | 'unblock' | 'verify' | 'unverify' | 'ackKey', address: string) =>
    ipcRenderer.invoke('interstem:contact', op, address),
  interStemInvite: (address: string) => ipcRenderer.invoke('interstem:invite', address),
  onInterStemChanged: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on('interstem:changed', handler);
    return () => ipcRenderer.removeListener('interstem:changed', handler);
  },
  onOpenMailConversation: (listener: (conversationId: string) => void) => {
    const handler = (_e: unknown, p: { conversationId: string }) => listener(p.conversationId);
    ipcRenderer.on('mail:openConversation', handler);
    return () => ipcRenderer.removeListener('mail:openConversation', handler);
  },
  onInterStemMail: (listener: (mail: { conversationId: string; from: string; name?: string; subject?: string }) => void) => {
    const handler = (_e: unknown, mail: { conversationId: string; from: string; name?: string; subject?: string }) => listener(mail);
    ipcRenderer.on('interstem:mail', handler);
    return () => ipcRenderer.removeListener('interstem:mail', handler);
  },
  setMailRead: (conversationIds: string[], read: boolean) =>
    ipcRenderer.invoke('mail:setRead', conversationIds, read),
  setMailArchived: (conversationIds: string[], archived: boolean) =>
    ipcRenderer.invoke('mail:setArchived', conversationIds, archived),
  snoozeMail: (conversationIds: string[], until: number | null) =>
    ipcRenderer.invoke('mail:snooze', conversationIds, until),
  deleteMailConversation: (conversationId: string) => ipcRenderer.invoke('mail:delete', conversationId),
  onPersonasChanged: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on('personas:changed', handler);
    return () => ipcRenderer.removeListener('personas:changed', handler);
  },
  onMailChanged: (listener: (change?: MailChange) => void) => {
    const handler = (_e: unknown, change?: MailChange) => listener(change ?? undefined);
    ipcRenderer.on('mail:changed', handler);
    return () => ipcRenderer.removeListener('mail:changed', handler);
  },

  setInboxArchived: (threadIds: string[], archived: boolean) =>
    ipcRenderer.invoke('inbox:setArchived', threadIds, archived),
  snoozeChats: (threadIds: string[], until: number | null) =>
    ipcRenderer.invoke('inbox:snooze', threadIds, until),
  setInboxRead: (threadIds: string[], read: boolean) =>
    ipcRenderer.invoke('inbox:setRead', threadIds, read),
  markInboxAllRead: () => ipcRenderer.invoke('inbox:markAllRead'),
  writeChatSubject: (threadId: string) => ipcRenderer.invoke('chats:writeSubject', threadId),
  onPinsChanged: (listener: (payload: { threadId: string }) => void) => {
    const handler = (_e: unknown, payload: { threadId: string }) => listener(payload);
    ipcRenderer.on('pins:changed', handler);
    return () => ipcRenderer.removeListener('pins:changed', handler);
  },
  onChatsChanged: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on('chats:changed', handler);
    return () => ipcRenderer.removeListener('chats:changed', handler);
  },
  onCacheFresh: (listener: (payload: { channel: string; result: unknown }) => void) => {
    const handler = (_e: unknown, payload: { channel: string; result: unknown }): void => listener(payload);
    ipcRenderer.on('cache:fresh', handler);
    return () => ipcRenderer.removeListener('cache:fresh', handler);
  },
  onResync: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on('client:resync', handler);
    return () => ipcRenderer.removeListener('client:resync', handler);
  },
  onLiveTurns: (listener: (turns: LiveTurn[]) => void) => {
    const handler = (_e: unknown, turns: LiveTurn[]) => listener(turns);
    ipcRenderer.on('client:liveTurns', handler);
    return () => ipcRenderer.removeListener('client:liveTurns', handler);
  },
  connectionState: () => ipcRenderer.invoke('client:connection'),
  onConnectionChanged: (listener: (reachable: boolean) => void) => {
    const handler = (_e: unknown, reachable: boolean) => listener(reachable);
    ipcRenderer.on('client:connectionChanged', handler);
    return () => ipcRenderer.removeListener('client:connectionChanged', handler);
  },

  listDevices: () => ipcRenderer.invoke('devices:list'),
  serverUpgradeStatus: () => ipcRenderer.invoke('serverUpgrade:status'),
  startServerUpgrade: () => ipcRenderer.invoke('serverUpgrade:start'),
  setServerAutoUpgrade: (auto: boolean) => ipcRenderer.invoke('serverUpgrade:setAuto', auto),
  onServerUpgradeChanged: (listener: (status: ServerUpgradeStatus) => void) => {
    const handler = (_e: unknown, status: ServerUpgradeStatus) => listener(status);
    ipcRenderer.on('serverUpgrade:changed', handler);
    return () => ipcRenderer.removeListener('serverUpgrade:changed', handler);
  },
  revokeDevice: (id: string) => ipcRenderer.invoke('devices:revoke', id),
  createPairingCode: (label: string) => ipcRenderer.invoke('devices:createPairingCode', label),
  clientInfo: () => ipcRenderer.invoke('client:info'),
  pairWithServer: (url: string, code: string) => ipcRenderer.invoke('client:pair', url, code),
  useBuiltInServer: () => ipcRenderer.invoke('client:useBuiltIn'),
  exportState: (passphrase: string) => ipcRenderer.invoke('stem:exportState', { passphrase }),

  getSettings: () => ipcRenderer.invoke('settings:get'),
  updateQuickChat: (patch: Partial<QuickChatSettings>) => ipcRenderer.invoke('settings:updateQuickChat', patch),
  getQuickChatShortcutStatus: () => ipcRenderer.invoke('quickchat:shortcutStatus'),
  updateWebSearch: (patch: Partial<WebSearchSettings>) =>
    ipcRenderer.invoke('settings:updateWebSearch', patch),
  updateEscapeAction: (action: EscapeAction) => ipcRenderer.invoke('settings:updateEscapeAction', action),
  getReleaseNotes: () => ipcRenderer.invoke('releaseNotes:get'),
  markReleaseNotesSeen: () => ipcRenderer.invoke('releaseNotes:markSeen'),
  updateReleaseNotesSettings: (patch: Partial<ReleaseNotesSettings>) =>
    ipcRenderer.invoke('settings:updateReleaseNotes', patch),
  onMenuCommand: (listener: (command: MenuCommand) => void) => {
    const handler = (_e: unknown, command: MenuCommand) => listener(command);
    ipcRenderer.on('menu:command', handler);
    return () => ipcRenderer.removeListener('menu:command', handler);
  },
  setMenuChats: (threadIds: string[], titles: string[]) => ipcRenderer.invoke('menu:setChats', threadIds, titles),
  getUpdateStatus: () => ipcRenderer.invoke('updates:get'),
  checkForUpdates: () => ipcRenderer.invoke('updates:check'),
  installUpdate: () => ipcRenderer.invoke('updates:install'),
  updateUpdatesSettings: (patch: Partial<UpdatesSettings>) =>
    ipcRenderer.invoke('settings:updateUpdates', patch),
  onUpdateStatus: (listener: (status: UpdateStatus) => void) => {
    const handler = (_e: unknown, status: UpdateStatus) => listener(status);
    ipcRenderer.on('updates:status', handler);
    return () => ipcRenderer.removeListener('updates:status', handler);
  },
  getThemeState: () => ipcRenderer.invoke('theme:state'),
  listThemes: () => ipcRenderer.invoke('themes:list'),
  updateThemeSettings: (patch: Partial<ThemeSettings>) => ipcRenderer.invoke('settings:updateTheme', patch),
  revealThemesFolder: () => ipcRenderer.invoke('themes:reveal'),
  onThemeChanged: (listener: (state: ThemeState) => void) => {
    const handler = (_e: unknown, state: ThemeState) => listener(state);
    ipcRenderer.on('client:themeChanged', handler);
    return () => ipcRenderer.removeListener('client:themeChanged', handler);
  },
  updateMemorySettings: (patch: Partial<MemoryModelSettings>) =>
    ipcRenderer.invoke('settings:updateMemory', patch),
  updateCustomInstructions: (patch: Partial<CustomInstructionsSettings>) =>
    ipcRenderer.invoke('settings:updateCustomInstructions', patch),
  updateSkillsSettings: (patch: Partial<SkillsSettings>) =>
    ipcRenderer.invoke('settings:updateSkills', patch),
  updateChatsSettings: (patch: Partial<ChatsSettings>) => ipcRenderer.invoke('settings:updateChats', patch),
  updateTasksSettings: (patch: Partial<TasksSettings>) => ipcRenderer.invoke('settings:updateTasks', patch),
  updateMailSettings: (patch: Partial<MailSettings>) => ipcRenderer.invoke('settings:updateMail', patch),
  updateDefaults: (patch: Partial<DefaultsSettings>) => ipcRenderer.invoke('settings:updateDefaults', patch),
  updateRetrievalSettings: (patch: PartialRetrievalSettings) =>
    ipcRenderer.invoke('settings:updateRetrieval', patch),
  testRetrievalEndpoint: (stage: RetrievalStage) => ipcRenderer.invoke('settings:testRetrieval', stage),
  getActivity: () => ipcRenderer.invoke('activity:snapshot'),
  onActivity: (listener: (snapshot: ActivitySnapshot) => void) => {
    const handler = (_e: unknown, snapshot: ActivitySnapshot) => listener(snapshot);
    ipcRenderer.on('activity:changed', handler);
    return () => ipcRenderer.removeListener('activity:changed', handler);
  },
  markActivitySeen: () => ipcRenderer.invoke('activity:markSeen'),
  getLocalEmbedStatus: () => ipcRenderer.invoke('embeddings:localStatus'),
  onLocalEmbedStatus: (listener: (status: LocalEmbedStatus) => void) => {
    const handler = (_e: unknown, status: LocalEmbedStatus) => listener(status);
    ipcRenderer.on('embeddings:localStatus', handler);
    return () => ipcRenderer.removeListener('embeddings:localStatus', handler);
  },
  getLocalRerankStatus: () => ipcRenderer.invoke('reranker:localStatus'),
  getFactRerankStatus: () => ipcRenderer.invoke('reranker:factStatus'),
  onFactRerankStatus: (listener: (status: FactRerankStatus) => void) => {
    const handler = (_: Electron.IpcRendererEvent, status: FactRerankStatus) => listener(status);
    ipcRenderer.on('reranker:factStatus', handler);
    return () => ipcRenderer.removeListener('reranker:factStatus', handler);
  },
  onLocalRerankStatus: (listener: (status: LocalRerankStatus) => void) => {
    const handler = (_e: unknown, status: LocalRerankStatus) => listener(status);
    ipcRenderer.on('reranker:localStatus', handler);
    return () => ipcRenderer.removeListener('reranker:localStatus', handler);
  },
  runQuickChat: (prompt: QuickChatPrompt) => ipcRenderer.invoke('quickchat:run', prompt),
  newQuickChatThread: () => ipcRenderer.invoke('quickchat:newThread'),
  handoffQuickChat: (payload: QuickChatHandoff) => ipcRenderer.invoke('quickchat:handoff', payload),
  onQuickChatHandoffRequest: (listener: (request: QuickChatHandoffRequest) => void) => {
    const handler = (_e: unknown, request: QuickChatHandoffRequest) => listener(request);
    ipcRenderer.on('quickchat:handoffRequest', handler);
    return () => ipcRenderer.removeListener('quickchat:handoffRequest', handler);
  },
  respondQuickChatHandoffRequest: (id: string, payload: QuickChatHandoff) =>
    ipcRenderer.send('quickchat:handoffSnapshot', id, payload),
  revealQuickChat: () => ipcRenderer.invoke('quickchat:reveal'),
  revealMain: () => ipcRenderer.invoke('main:reveal'),
  hideQuickChat: () => ipcRenderer.invoke('quickchat:hide'),
  openQuickChatPrivacy: (which: 'screen' | 'accessibility') => ipcRenderer.invoke('quickchat:openPrivacy', which),
  openManageFromQuickChat: (tab: ManageTabId, intent?: ManageIntent) => ipcRenderer.invoke('quickchat:openManage', tab, intent),
  compactQuickChat: (chip?: boolean) => ipcRenderer.invoke('quickchat:compact', chip === true),
  newQuickChatTab: () => ipcRenderer.invoke('quickchat:newTab'),
  switchQuickChatTab: (id: string) => ipcRenderer.invoke('quickchat:switchTab', id),
  closeQuickChatTab: (id: string) => ipcRenderer.invoke('quickchat:closeTab', id),
  onQuickChatTabs: (listener: (tabs: QuickChatTabs) => void) => {
    const handler = (_e: unknown, tabs: QuickChatTabs) => listener(tabs);
    ipcRenderer.on('quickchat:tabs', handler);
    return () => ipcRenderer.removeListener('quickchat:tabs', handler);
  },
  minimizeQuickChat: () => ipcRenderer.invoke('quickchat:minimize'),
  expandQuickChat: () => ipcRenderer.invoke('quickchat:expand'),
  onQuickChatMini: (listener: (mini: QuickChatMini | null) => void) => {
    const handler = (_e: unknown, mini: QuickChatMini | null) => listener(mini);
    ipcRenderer.on('quickchat:mini', handler);
    return () => ipcRenderer.removeListener('quickchat:mini', handler);
  },
  onQuickChatCloseTab: (listener: (request: { id: string }) => void) => {
    const handler = (_e: unknown, request: { id: string }) => listener(request);
    ipcRenderer.on('quickchat:closeTabRequest', handler);
    return () => ipcRenderer.removeListener('quickchat:closeTabRequest', handler);
  },
  onQuickChatFocus: (listener: (focus: QuickChatFocus) => void) => {
    const handler = (_e: unknown, focus: QuickChatFocus) => listener(focus);
    ipcRenderer.on('quickchat:focus', handler);
    return () => ipcRenderer.removeListener('quickchat:focus', handler);
  },
  onQuickChatStatus: (listener: (status: QuickChatStatus) => void) => {
    const handler = (_e: unknown, status: QuickChatStatus) => listener(status);
    ipcRenderer.on('quickchat:status', handler);
    return () => ipcRenderer.removeListener('quickchat:status', handler);
  },
  onQuickChatAdopt: (listener: (payload: QuickChatAdopt) => void) => {
    const handler = (_e: unknown, payload: QuickChatAdopt) => listener(payload);
    ipcRenderer.on('quickchat:adopt', handler);
    return () => ipcRenderer.removeListener('quickchat:adopt', handler);
  },
  onQuickChatSessionStarted: (listener: (payload: QuickChatSessionStarted) => void) => {
    const handler = (_e: unknown, payload: QuickChatSessionStarted) => listener(payload);
    ipcRenderer.on('quickchat:sessionStarted', handler);
    return () => ipcRenderer.removeListener('quickchat:sessionStarted', handler);
  },
  onHudPlayChime: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on('hud:playChime', handler);
    return () => ipcRenderer.removeListener('hud:playChime', handler);
  }
};

contextBridge.exposeInMainWorld('stem', api);
