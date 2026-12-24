import type { MatterActionFailure } from "../../shared/matter-contracts";

export class MatterActionError extends Error {
  readonly failure: MatterActionFailure;

  constructor(failure: MatterActionFailure) {
    super(failure.issue);
    this.failure = failure;
  }
}
