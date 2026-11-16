export * from './map/types.ts';
export * from './security/index.ts';
export * as hashCore from './core/hash/index.ts';
export * from './map/manifest.ts';
export { MapStore, MapStoreError } from './map/store.ts';
export type {
  FileIssue,
  StoreValidationOptions,
  ValidationState,
  VerifyReport,
} from './map/store.ts';
export {
  VALIDATION_CODE_FILES,
  computeValidationCodeHash,
  validationCodeHash,
} from './map/validation-code.ts';
export { errorsOnly, formatIssues, validateBase } from './map/validate.ts';
export { validateSchema } from './map/schema.ts';
export {
  affineCalibration,
  calibrationFromGrid,
  isMetricCalibration,
  maxRoundTripError,
  project,
  roundTripStats,
  unproject,
  validateCalibration,
} from './map/coord.ts';
export type { RoundTripStats } from './map/coord.ts';
export {
  calibrationFromVisionSummary,
  calibrationFromVisualManifest,
  deriveCalibration,
} from './map/calibrate.ts';
export type { CalibrationPatch } from './map/calibrate.ts';
export { ensureEntityAudit, missingAuditCount } from './map/audit.ts';
export {
  applyDerived,
  deriveChokes,
  deriveMap,
  deriveRegions,
  deriveRoutes,
} from './map/derive.ts';
export type { DeriveOptions, DeriveResult } from './map/derive.ts';
export { finalizeMap, writeMapReadme } from './map/deliverables.ts';
export { writePreviewArtifacts } from './map/preview-image.ts';
export {
  buildRenderFrame,
  createViewProjection,
  frameToSvg,
  renderViewerHtml,
  resolveViewId,
} from './view/index.ts';
export type {
  CellShape,
  FramePrimitive,
  RenderFrame,
  RenderFrameOptions,
  RenderViewId,
  ViewProfile,
  ViewProjection,
  ViewerOptions,
} from './view/index.ts';
export { runValidationReport, writeValidationReport } from './map/validation-report.ts';
export type { ValidationCheck, ValidationReport } from './map/validation-report.ts';
export {
  assertInteractionTarget,
  interactionIssues,
  pickHotspot,
  raycastHotspot,
  resolveInteraction,
} from './map/interact.ts';
export type {
  InteractionMode,
  InteractionTarget,
  InteractQuery,
  InteractResult,
  RaycastResult,
} from './map/interact.ts';
export {
  canonicalJson,
  contentHash,
  filesHash,
  freezeHash,
  geometryHash,
  hashProfileOf,
  hashSpec,
  isDynPath,
  isLogPath,
  isVarPath,
  HASH_PROFILE,
  sha256,
} from './map/hash.ts';
export type { ContentHashOptions, HashLayers, HashProfile } from './map/hash.ts';
export { visualHashFromBuffers, visualSemanticProjection, VISUAL_HASH_SCHEMA } from './map/visual-hash.ts';
export { bitboardStride, decodeWalkable, encodeWalkable } from './map/bitboard.ts';
export { decodeRle, encodeRle } from './map/rle.ts';
export { defaultProfile, validateProfile } from './map/profile.ts';
export { renderSvg } from './map/preview.ts';
export { importFile, importText, formatFromPath, importCsv, importJson, importTmx, importLdtk } from './import/index.ts';
export type { ImportFileOptions, ImportFormat } from './import/index.ts';
export { generateFixture } from './fixtures/generate.ts';
export type { FixtureKind, FixtureOptions } from './fixtures/generate.ts';
export {
  AdapterError,
  MemoryCaptureAdapter,
  MemoryReflexAdapter,
  captureConfigIssues,
  captureForVision,
  captureFrame,
  executeReflex,
  importFrame,
} from './vision/adapters.ts';
export type {
  CaptureAdapter,
  CaptureFrame,
  CaptureOutcome,
  CaptureRequest,
  CaptureSource,
  CaptureStatus,
  ReflexAction,
  ReflexActionKind,
  ReflexAdapter,
  ReflexOutcome,
  ReflexResult,
  ReflexStatus,
} from './vision/adapters.ts';
export { ANNOTATION_CONFIDENCE, annotationVerdict } from './vision/adapters.ts';
export type {
  AnnotationVerdict,
  BlockerObservation,
  CaptureAnnotation,
  LadderObservation,
  PixelBox,
} from './vision/adapters.ts';
export {
  LADDER_AUTO_CONFIDENCE,
  applyLadderTiles,
  projectBox,
  projectLadderAnnotation,
} from './vision/ladder-projection.ts';
export type {
  DroppedLadderTile,
  LadderProjection,
  LadderProjectionOptions,
  LadderTile,
} from './vision/ladder-projection.ts';
export { astar, dijkstra } from './nav/astar.ts';
export type { PathOptions, PathResult } from './nav/astar.ts';
export { astarHpa, clearHpaCache } from './nav/hpa.ts';
export type { HpaOptions, HpaResult, HpaStats } from './nav/hpa.ts';
export { astarJps } from './nav/jps.ts';
export type { JpsOptions, JpsResult } from './nav/jps.ts';
export { astarTheta } from './nav/theta.ts';
export type { ThetaOptions, ThetaResult } from './nav/theta.ts';
export { DStarLite, dstarLite } from './nav/dstar.ts';
export type { DStarLiteOptions, DStarResult } from './nav/dstar.ts';
export {
  buildFlowField,
  flowReachable,
  walkFlow,
} from './nav/flow.ts';
export type {
  FlowDirection,
  FlowField,
  FlowFieldOptions,
  FlowQuery,
  FlowWalkResult,
} from './nav/flow.ts';
export {
  multiAgentConflicts,
  planMultiAgent,
} from './nav/multi.ts';
export type {
  AgentPath,
  CbsOptions,
  MultiAgent,
  MultiAgentResult,
} from './nav/multi.ts';
export {
  orcaSimulate,
  orcaStep,
  solveLinearProgram,
} from './nav/orca.ts';
export type {
  OrcaAgent,
  OrcaOptions,
  OrcaResult,
  OrcaSimulationAgent,
  OrcaStepReport,
  OrcaVector,
} from './nav/orca.ts';
export {
  collectPortalEdges,
  crossMapRoute,
  findMapChain,
  portalRequirementMet,
} from './nav/cross-map.ts';
export type {
  CrossMapLeg,
  CrossMapRoute,
  CrossMapRouteOptions,
  PortalEdge,
  PortalGraphOptions,
  PortalRequirement,
} from './nav/cross-map.ts';
export {
  buildLaneGraph,
  computeLaneRoute,
  laneIssues,
} from './nav/lane.ts';
export type {
  LaneGraph,
  LaneRoute,
  LaneRouteOptions,
  LaneSegment,
} from './nav/lane.ts';
export {
  EXPERIENCE_PROFILES,
  EXPERIENCE_SCHEMA,
  ExperienceError,
  emptyExperienceGraph,
  experienceIssues,
  experienceSummary,
  invalidateExperience,
  learnFromTraversal,
  pruneBlockedEdges,
  pruneStaleEdges,
  routeWithExperience,
  turnsOf,
} from './nav/experience.ts';
export type {
  ExperienceCase,
  ExperienceEdge,
  ExperienceGraph,
  ExperienceNode,
  ExperienceProfile,
  ExperienceQuery,
  ExperienceQueryResult,
  LearnOptions,
  TraversalObservation,
} from './nav/experience.ts';
export {
  EXPERIENCE_FILE,
  NAV_DIR,
  experienceDir,
  experiencePath,
  loadExperience,
  loadExperienceFor,
  maintainExperience,
  segmentClear,
  writeExperience,
} from './map/experience-store.ts';
export {
  applyLogRetention,
  dailyLogBuckets,
  dailyLogPath,
  scanLogPrivacy,
} from './map/log-retention.ts';
export type {
  LogPrivacyIssue,
  LogRetentionOptions,
  LogRetentionReport,
} from './map/log-retention.ts';
export {
  LOG_DAYS_DIR,
  LOG_SUMMARIES_DIR,
  archiveLogDays,
  dayOf,
  groupByDay,
  isArchivedSegment,
  listDaySummaries,
  loadDaySummary,
  logDayPath,
  logDaysDir,
  logSummaryPath,
  logSummariesDir,
  summariseMetrics,
} from './map/log-archive.ts';
export type {
  ArchiveDayReport,
  ArchiveResult,
  DaySummary,
} from './map/log-archive.ts';
export { computeRoute } from './nav/route.ts';
export type { RouteOptions, RouteResult } from './nav/route.ts';
export { RouteCache, defaultRouteCache, routeCacheKey } from './nav/cache.ts';
export type {
  RouteCacheEntry,
  RouteCacheKey,
  RouteCacheOptions,
  RouteCacheStats,
} from './nav/cache.ts';
export { computePlatformRoute } from './nav/platform.ts';
export type { PlatformRouteOptions, PlatformRouteResult } from './nav/platform.ts';
export { MapIndex, MapQueryError } from './query/index.ts';
export type {
  IndexedEntity,
  MapIndexOptions,
  NearResult,
  PointRef,
  ResolvedPoint,
} from './query/index.ts';
export { renderCard } from './card/index.ts';
export type { CardDynView, CardOptions } from './card/index.ts';
export { buildImageMap, parseCharacterSeeds } from './image/build.ts';
export { ImageError } from './image/errors.ts';
export type { ImageErrorCode } from './image/errors.ts';
export { contentBounds, cropStitch } from './image/stitch.ts';
export type { ContentBoundsOptions, PixelBounds } from './image/stitch.ts';
export { classifyTileKind } from './image/tile-model.ts';
export {
  buildTextureSignature,
  clusterTextureCells,
  textureSimilarity,
} from './image/dedup.ts';
export type {
  DedupOptions,
  TextureClusterResult,
  TextureKind,
  TextureSignature,
  TextureSimilarity,
} from './image/dedup.ts';
export { renderMapImage } from './image/render.ts';
export { buildVisualAtlas, decodeVisualBinary, encodeVisualBinary } from './image/visual-format.ts';
export {
  DYN_SCHEMA,
  DYN_BACKEND_FILE,
  DYN_SCHEMA_V1,
  DYN_SQLITE_FILE,
  DynError,
  computeDynHash,
  dynBackendPath,
  dynBoundaryIssues,
  dynSqlitePath,
  dynStateFactIssues,
  dynStateIssues,
  loadDynAssets,
  loadDynState,
  loadJsonDynState,
  probeDynState,
  resolveDynBackend,
  updateDynState,
  updateJsonDynState,
  verifyDyn,
  writeDynAssets,
  writeDynState,
  writeJsonDynState,
} from './map/dyn-store.ts';
export type {
  DynBackend,
  DynBundle,
  DynIssue,
  DynProbe,
  DynVerifyReport,
} from './map/dyn-store.ts';
export {
  applySqliteDynUpdates,
  archiveSqliteDynState,
  exportDynToJson,
  listSqliteDynConflicts,
  loadSqliteDynState,
  migrateDynToSqlite,
  writeSqliteDynState,
} from './map/dyn-sqlite.ts';
export type {
  DynArchiveOptions,
  DynArchiveReport,
  DynConflictRecord,
  DynStoreMigrationReport,
} from './map/dyn-sqlite.ts';
export {
  JsonDynRepository,
  SqliteDynRepository,
  createDynRepository,
} from './map/dyn-repository.ts';
export type { DynRepository, DynRepositoryKind } from './map/dyn-repository.ts';
export {
  DYN_ACTOR_KINDS,
  DYN_ACTOR_STATES,
  DYN_FACT_SOURCES,
  DYN_SCOPES,
  DynFactError,
  actorFactSource,
  actorOrigin,
  applyDynUpdates,
  dynFactIssues,
  dynFactSummary,
  evaluateDynActor,
  evaluateDynActors,
} from './map/dyn-facts.ts';
export type {
  ApplyDynOptions,
  DynFactIssue,
  DynFactView,
  DynUpdate,
} from './map/dyn-facts.ts';
export { buildWorldSnapshot, loadWorldSnapshot, worldPlayerRef } from './map/world.ts';
export type { WorldSnapshot, WorldSnapshotOptions } from './map/world.ts';
export { createDynWriter, DynWriter } from './map/dyn-writer.ts';
export { sweepDynState } from './map/dyn-sweep.ts';
export type { DynSweepOptions, DynSweepResult } from './map/dyn-sweep.ts';
export {
  DYN_GATE_DEFAULTS,
  candidateFromActor,
  evaluateDynCandidate,
  gatePersistence,
  gateRelevance,
  gateSemantic,
  gateSensor,
} from './map/dyn-gates.ts';
export {
  DynPromotionError,
  demoteDynActor,
  promoteDynActor,
} from './map/dyn-promote.ts';
export type {
  DynDemoteResult,
  DynPromoteOptions,
  DynPromoteResult,
} from './map/dyn-promote.ts';
export type {
  DynCandidate,
  DynGate,
  DynGateDecision,
  DynGateOptions,
} from './map/dyn-gates.ts';
export {
  LOG_DIR,
  LOG_EVENT_TYPES,
  LOG_FILE,
  LOG_SOURCES,
  LOG_VERSION,
  LogError,
  logEventIssues,
  validateLogEvent,
} from './map/log.ts';
export type {
  LogBundle,
  LogEvent,
  LogEventType,
  LogIssue,
  LogSource,
  LogVerifyReport,
} from './map/log.ts';
export {
  LOG_MAX_EVENT_BYTES,
  LOG_PARTS_DIR,
  LOG_DEFAULT_ROTATE_BYTES,
  appendLog,
  compressLog,
  listLogEvents,
  listLogSegments,
  loadLogEvents,
  logCompressionCodec,
  logDir,
  logPartsDir,
  logPath,
  rotateLog,
  tailLogEvents,
  verifyLog,
} from './map/log-store.ts';
export type {
  LogAppendInput,
  LogCodec,
  LogCompressReport,
  LogQuery,
  LogRotateReport,
  LogSegment,
} from './map/log-store.ts';
export { replayLog } from './map/log-replay.ts';
export type { LogReplayOptions, LogReplayResult } from './map/log-replay.ts';
export { computeLogMetrics } from './map/log-metrics.ts';
export type { LogMetrics } from './map/log-metrics.ts';
export { PlayerInStaticError, playerBaseIssues, playerVisualIssues } from './map/static-boundary.ts';
export { migratePlayerToDyn } from './map/dyn-migrate.ts';
export type { PlayerMigrationResult } from './map/dyn-migrate.ts';
export {
  VAR_SCHEMA,
  VarError,
  assertNoVarConflicts,
  evaluateWhen,
  parseVarContext,
  parseVarPatch,
  selectActiveVars,
  varSetHash,
} from './map/var.ts';
export type {
  QuestState,
  VarChunkDiff,
  VarContext,
  VarEntityGroup,
  VarEntityPatch,
  VarPatch,
  VarPortalPatch,
  VarRegionPatch,
  VarScope,
  VarSet,
  VarTileDiff,
  VarWhen,
} from './map/var.ts';
export {
  VAR_DIR,
  listVarIds,
  loadActiveVarSet,
  loadAllVars,
  loadVar,
  varDir,
  varPath,
  varSetAt,
  writeVar,
} from './map/var-store.ts';
export { mergeVarSet } from './map/merge.ts';
export type { VarMergedMap } from './map/merge.ts';
export { writeVarPreview } from './map/var-preview.ts';
export type { VarPreviewResult } from './map/var-preview.ts';
export type {
  AtlasEntry,
  BuildImageOptions,
  BuildImageResult,
  CharacterRecord,
  CharacterSeed,
  GridSpec,
  RawVisualBinary,
  RgbImage,
  RgbaImage,
  StaticCharacterRecord,
  StaticCharacterSprite,
  StitchFrame,
  StitchResult,
  TerrainModel,
  VisualManifest,
  VisualSchema,
} from './image/types.ts';
