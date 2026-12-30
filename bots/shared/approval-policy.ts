// The approval switch the person hasn't decided yet: writing outside the
// workspace without deleting anything (a production PUT/POST, a config file
// changed on another machine, SQL UPDATE/INSERT). true asks the person, false
// lets it through like work inside the workspace. Deleting outside the
// workspace and releases ask either way. See docs/approvals.md.
export const ASK_OUTSIDE_WRITES = true;
