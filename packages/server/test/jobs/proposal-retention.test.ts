import { CLOSED_PROPOSAL_RETENTION_DAYS } from "@awiki/core";
import { describe, expect, it } from "vitest";
import { RETENTION } from "../../src/index.js";
import { DAY } from "./cleanup-fixtures.js";

// D55, §18.4: a fork deleted at t withdraws its proposal at t and is purged at
// t + the trash time; a proposal withdrawn by hand at t must be deleted at the
// same time, or reviewers could tell the two apart. The cleanup step itself
// comes with #233, which first writes proposals.
describe("closed merge proposal retention (D55)", () => {
  it("is exactly as long as a deleted page waits before it is purged", () => {
    expect(CLOSED_PROPOSAL_RETENTION_DAYS * DAY).toBe(RETENTION.deletedPagesMs);
  });
});
