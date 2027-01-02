// The approval switches. What can't be taken back asks either way (shared/danger.ts);
// these decide what the older rules leave to it. See docs/approvals.md.

// Editing a file outside a main chat's folders with an editing tool: true asks
// the person. Writes by commands go through the approval gate, which doesn't ask
// about writes, whatever this says.
export const ASK_OUTSIDE_WRITES = false;

// Deleting a named item under /tmp or /var/tmp on another machine: true counts
// it as scratch, like the temp folders here; false asks.
export const REMOTE_TMP_IS_SCRATCH = true;

/** The switches as the checks read them, so a test can flip one. */
export const approvalPolicy = { askOutsideWrites: ASK_OUTSIDE_WRITES, remoteTmpIsScratch: REMOTE_TMP_IS_SCRATCH };
