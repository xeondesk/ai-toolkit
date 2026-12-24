export const EVENT_SCHEMA_VERSION = '1.0' as const;

export const DOMAIN_EVENT_TYPES = [
  'task.submitted',
  'task.validated',
  'task.planned',
  'task.started',
  'task.step.started',
  'task.step.completed',
  'tool.requested',
  'tool.authorized',
  'tool.denied',
  'approval.requested',
  'approval.granted',
  'approval.rejected',
  'approval.expired',
  'worker.leased',
  'worker.heartbeat',
  'artifact.created',
  'verification.started',
  'verification.completed',
  'candidate.verified',
  'task.changes_requested',
  'publication.authorized',
  'publication.rejected',
  'draft_pr.created',
  'task.failed',
  'task.cancelled',
] as const;

export type DomainEventType = (typeof DOMAIN_EVENT_TYPES)[number];

export interface EventProducer {
  service: string;
  identity: string;
}

export interface EventEnvelope<TPayload = unknown> {
  eventId: string;
  eventType: DomainEventType | string;
  schemaVersion: string;
  occurredAt: string;
  tenantId?: string;
  projectId?: string;
  aggregateType: string;
  aggregateId: string;
  correlationId: string;
  causationId?: string;
  /** W3C trace id shared by every span of the task trace. */
  traceId?: string;
  /** W3C span id of this event inside the task trace. */
  spanId?: string;
  /** Parent span id (the task root span for task-aggregate events). */
  parentSpanId?: string;
  producer: EventProducer;
  payload: TPayload;
}
