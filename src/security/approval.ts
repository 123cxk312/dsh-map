export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';

export interface ApprovalRequest {
  readonly path: string;
  readonly reason: string;
  readonly toolName?: string;
  readonly callId?: string;
  readonly agent?: unknown;
  readonly signal?: AbortSignal;
}

export interface ApprovalBridge {
  request(input: ApprovalRequest): Promise<ApprovalOutcome>;
}
