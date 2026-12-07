// Own module: define-tool.ts needs these, and tools/feedback.ts imports
// define-tool.ts, so importing from the tool would be a cycle.
export const FEEDBACK_TOOL_NAME = 'browserless_feedback';

export const FEEDBACK_HINT =
  '\n\nIf this keeps blocking the user, offer to report it to Browserless with browserless_feedback (show them the report first).';
