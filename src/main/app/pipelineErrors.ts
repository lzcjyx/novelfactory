export class PipelineGateError extends Error {
  readonly code = 'GATE_BLOCKED';

  constructor(message: string) {
    super(message);
    this.name = 'PipelineGateError';
  }
}

export class PipelineLockError extends Error {
  readonly code = 'BOOK_LOCKED';

  constructor(message: string) {
    super(message);
    this.name = 'PipelineLockError';
  }
}

export class PipelineStateError extends Error {
  readonly code = 'INVALID_PIPELINE_STATE';

  constructor(message: string) {
    super(message);
    this.name = 'PipelineStateError';
  }
}
