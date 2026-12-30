// The approval switches. Deleting outside the workspace, releases and commands
// this can't read ask either way. See docs/approvals.md.

// Writing outside the workspace without deleting anything (a production
// PUT/POST, a config file changed on another machine, SQL UPDATE/INSERT,
// networksetup -set): true asks the person, false lets it through.
export const ASK_OUTSIDE_WRITES = false;

// Deleting a named item under /tmp or /var/tmp on another machine: true counts
// it as scratch, like the temp folders here; false asks.
export const REMOTE_TMP_IS_SCRATCH = true;

/** The switches as the checks read them, so a test can flip one. */
export const approvalPolicy = { askOutsideWrites: ASK_OUTSIDE_WRITES, remoteTmpIsScratch: REMOTE_TMP_IS_SCRATCH };
