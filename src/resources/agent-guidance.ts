import type { FastMCP } from 'fastmcp';
import type { McpConfig } from '../@types/types.js';
import {
  AGENT_SYSTEM_PROMPT,
  COMPLIANT_AGENT_SYSTEM_PROMPT,
  SELF_CHECK_DIRECTIVE,
  fileTransferModeNote,
  sessionContinuityNote,
} from '../skills/system-prompt.js';
import { isCompliant } from '../tools/compliance.js';
import { mediaOrigin } from '../lib/agent-media.js';

export const AGENT_GUIDANCE_URI = 'browserless://docs/browser-agent';

const HTTP_HANDOFF_NOTE =
  ' When blocked by a step requiring human input, stop browser actions and keep the existing session open. If your client renders MCP Apps widgets (inline viewers in the conversation), call browserless_live_url with action handoff, that sessionId, and specific plain-text instructions; display its viewRef with browserless_show; ask the person to complete the step, click Done in the viewer, then reply here; on their return, check handoff_status with the viewRef and resume with a fresh snapshot in the same session only after reason userDone. If your client does not render MCP Apps widgets, or you cannot tell, do not call handoff (it returns an error there): run the liveURL command with interactable: true and specific instructions as the last command of its call with keepSessionAlive: true, give the person the returned link, ask them to complete the step, click Done, then reply here, and resume with a fresh snapshot in the same session after they confirm. Either way, do not continue automation or create another browser while waiting. For userFailed, expiry, disconnection, or unavailable status, explain the outcome and ask how to proceed; do not assume success.';

const MEDIA_NOTE =
  ' Media-producing calls may return an exact viewRef in text. When the user wants to see captured screenshots or a completed video, call browserless_show with that reference. It displays the existing capture and never repeats browser actions.';

export const agentGuidanceText = (config: McpConfig): string => {
  if (isCompliant(config)) {
    return (
      COMPLIANT_AGENT_SYSTEM_PROMPT +
      SELF_CHECK_DIRECTIVE +
      sessionContinuityNote(config.transport)
    );
  }
  return (
    AGENT_SYSTEM_PROMPT +
    fileTransferModeNote(config.transport, config.mcpBaseUrl) +
    SELF_CHECK_DIRECTIVE +
    sessionContinuityNote(config.transport) +
    (config.transport === 'httpStream' ? HTTP_HANDOFF_NOTE : '') +
    (mediaOrigin(config) ? MEDIA_NOTE : '')
  );
};

export function registerAgentGuidanceResource(
  server: FastMCP,
  config: McpConfig,
): void {
  server.addResource({
    uri: AGENT_GUIDANCE_URI,
    name: 'Browserless agent guidance',
    mimeType: 'text/markdown',
    async load() {
      return { text: agentGuidanceText(config) };
    },
  });
}
