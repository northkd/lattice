interface ResearchActor {
  principal?: { iss: string; sub: string } | null;
  expiresAt?: number | null;
}

interface CollaborationAccess {
  cwd: string;
  ownerKey: string;
  write?: boolean;
  revalidate(): Promise<void>;
}

export class ResearchCollaborationError extends Error {
  constructor(statusCode: number, code: string);
  readonly statusCode: number;
  readonly code: string;
}

export class ResearchSessionError extends Error {
  constructor(statusCode: number, code: string);
  readonly statusCode: number;
  readonly code: string;
}

export class ResearchSupervisorError extends Error {
  constructor(statusCode: number, code: string);
  readonly statusCode: number;
  readonly code: string;
}

interface CollaborationService {
  snapshot(access: CollaborationAccess): Promise<unknown>;
  mutate(access: CollaborationAccess, body: Record<string, unknown>, actor: ResearchActor): Promise<unknown>;
  native(access: CollaborationAccess, body: Record<string, unknown>, actor: ResearchActor): Promise<unknown>;
  assertParticipationAllowed(input: {
    cwd: string;
    sessionId: string;
    via: string;
    researchSession?: { parentSessionId: string; tenureId?: string };
  }): void;
  isCurrentMainSession?(sessionId: string): boolean;
  hasActiveChildren?(sessionId: string): boolean;
  hasReactivatedReservation?(spawnToken: string): boolean;
}

interface ResearchServiceRequest extends ResearchActor { body: unknown }

export function resolveResearchReceiptsDir(options?: {
  privateDir?: string;
  receiptsDir?: string;
  stateDir?: string;
}): string;

export function resolveSessionRestrictionsDir(options?: {
  privateDir?: string;
  sessionRestrictionsDir?: string;
  stateDir?: string;
}): string;

interface SupervisionSnapshot {
  enabled: boolean;
  tenureId: string | null;
  status: string;
  [key: string]: unknown;
}

export function createResearchServices(options: Record<string, unknown>): {
  collaboration: CollaborationService;
  dispatch: {
    handle(input: ResearchServiceRequest): Promise<unknown>;
    reopenAssignment?(input: Record<string, unknown>): Promise<unknown>;
    isCompleted(token: string): boolean;
    isAssignmentNonActive?(token: string): boolean;
    completedAt?(token: string): number | null;
    isWaitingCoordinator(sessionId: string, tenureId?: string): boolean;
  };
  communication: {
    handle(input: ResearchServiceRequest): Promise<unknown>;
    isCompleted(token: string): boolean;
    completedAt?(token: string): number | null;
    hasOpenRequests?(sessionId: string): boolean;
    hasOpenParentRequest?(sessionId: string): boolean;
    clearTerminalReport?(spawnToken: string, reopenedById: string): void;
    listForScope?(scope: { cwd: string; ownerKey: string; limit?: number }): unknown[];
  };
  sessions: { create(input: ResearchServiceRequest): Promise<unknown> };
  supervisor: {
    handleExtensionEvent(input: ResearchServiceRequest): Promise<unknown>;
    handleSupervisorReport(input: ResearchServiceRequest): Promise<unknown>;
    snapshotForScope(scope: { cwd: string; ownerKey: string }, currentTenureId?: string | null): SupervisionSnapshot | null;
    isActivePersistentSupervisor(sessionId: string): boolean;
    isHibernatedSupervisor(sessionId: string): boolean;
    wakeSupervisor(sessionId: string, reason?: string): Promise<boolean>;
    tick(): Promise<void>;
    dispose(): void;
  };
  receipts: {
    directory: string;
    keyId: string;
    publicKeyPem: string;
    publicKeyFile: string;
    recordReviewInputDelivery(input: Record<string, unknown>): Record<string, unknown>;
    recordReviewRoundReceipt(input: Record<string, unknown>): Record<string, unknown>;
    recordReviewRunTermination(input: Record<string, unknown>): Record<string, unknown>;
    recordExecutionReceipt(input: Record<string, unknown>): Record<string, unknown>;
    recordPublicationConfirmationReceipt(input: Record<string, unknown>): Record<string, unknown>;
    revokePublication(input: Record<string, unknown>): Record<string, unknown>;
    commitAcceptanceInvalidation(input: Record<string, unknown>): Record<string, unknown>;
    recordColdReadIsolationReceipt(input: Record<string, unknown>): Record<string, unknown>;
    recordDispatchTaskExecution(input: Record<string, unknown>): Record<string, unknown>;
  };
  receiptsDir: string;
  sessionRestrictionsDir: string;
  onSessionEvent(sessionId: string, event: unknown, meta?: { source?: string; trustedHostRuntime?: boolean; sequence?: number; launchId?: string; reportAttempt?: number }): void;
  invalidateSessionObservation(sessionId: string): void;
  getObservedModel(sessionId: string): { observedProvider: string | null; observedModel: string | null; observedAt: string } | null;
  router: { handle(input: ResearchServiceRequest): Promise<{ status: 'ok'; decisionId: string }> };
  tick(): Promise<unknown>;
  dispose(): void;
};
