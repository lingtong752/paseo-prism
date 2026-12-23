import type { MatterActionFailure } from "../../shared/matter-contracts";

export class MatterActionError extends Error {
  constructor(readonly failure: MatterActionFailure) {
    super(failure.issue);
  }
}
