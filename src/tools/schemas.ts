import { z } from 'zod';
import { UNSAFE_DIAGNOSTIC_CHARACTERS } from '../lib/diagnostic-string.js';
import {
  PERSONA_FIELDS,
  PersonaOptionsSchema,
  ProxyOptionsSchema,
} from '../lib/agent-client.js';

// NUL remains the legacy exported/diagnostic key separator in agent-client.ts.
// Keep control characters out of these public string fields.
const NUL = String.fromCharCode(0);

// Preserve the existing trimmed, non-empty, NUL-free input contract. Internal
// session lookup uses a structured tuple, not the legacy exported key string.
const nulSafeString = (label: string) =>
  z
    .string()
    .trim()
    .min(1)
    .refine((v) => !v.includes(NUL), {
      message: `${label} must not contain NUL characters`,
    });

// Agent commands use these schemas rather than defineTool's validateUrl hook.
// Parse the URL so malformed authorities fail validation too.
const httpUrlString = (label: string) =>
  z
    .string()
    .trim()
    .min(1)
    .refine(
      (v) => {
        try {
          return ['http:', 'https:'].includes(new URL(v).protocol);
        } catch {
          return false;
        }
      },
      { message: `${label} must be an http:// or https:// URL` },
    );

export function profileField(whenLoaded: string, extra = '') {
  const description =
    `Optional name of an authentication profile to hydrate into the browser ${whenLoaded}. ` +
    "The profile's cookies, localStorage, and IndexedDB are restored into the session before the request runs. " +
    "The profile must already exist for the API token in use — create one with Browserless.saveProfile in a live agent session, or import the user's local browser sign-ins with the Browserless CLI (load the `profile-import` skill)." +
    extra;
  return nulSafeString('profile').optional().describe(description);
}

const sessionIdField = z
  .string()
  .trim()
  .min(1)
  .refine((value) => value.search(UNSAFE_DIAGNOSTIC_CHARACTERS) === -1, {
    message:
      'sessionId must not contain control, format, or line separator characters',
  })
  .optional()
  .describe(
    'The `sessionId` returned by your previous browserless_agent call in this ' +
      'conversation. For a kept-alive browser, echo it back on EVERY subsequent call ' +
      'to keep its page state (current URL, cookies, filled forms, open tabs); ' +
      'omitting it starts a blank browser. Use a one-shot reply’s id only for reporting the outcome. ' +
      'Only ever pass a value the ' +
      'server returned — never invent one.',
  );

const WaitUntilSchema = z.enum([
  'load',
  'domcontentloaded',
  'networkidle0',
  'networkidle2',
]);

const GotoCommandSchema = z.object({
  method: z.literal('goto'),
  params: z.object({
    url: httpUrlString('url').describe(
      'The URL to navigate to. Must be http:// or https://.',
    ),
    waitUntil: WaitUntilSchema.optional().describe(
      'When to consider navigation complete. Defaults to "domcontentloaded". Avoid networkidle0/networkidle2 unless explicitly needed — they hang on SPAs and dynamic sites.',
    ),
    timeout: z
      .number()
      .optional()
      .describe('Navigation timeout in milliseconds'),
  }),
});

const SnapshotCommandSchema = z.object({
  method: z.literal('snapshot'),
  params: z
    .object({
      maxElements: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('Maximum number of elements to return (default 500)'),
      from: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          'Position of the first element to show (1-based). A long snapshot is ' +
            'returned in pages; pass the `from` value its last line gives to read the next page.',
        ),
      targetId: z
        .string()
        .optional()
        .describe(
          'Optional tab targetId to peek at without switching the active tab. ' +
            'Obtain via getTabs or a prior snapshot response. Omit to snapshot the active tab.',
        ),
      full: z
        .boolean()
        .optional()
        .describe(
          'Force a complete snapshot instead of a diff. Snapshots normally return ' +
            'only what changed since your previous one; set full:true when you no ' +
            'longer have that previous snapshot in context (e.g. it was summarized ' +
            'away) and need the entire element list again.',
        ),
    })
    .optional()
    .default({}),
});

const GetTabsCommandSchema = z.object({
  method: z.literal('getTabs'),
  params: z.object({}).optional().default({}),
});

const SwitchTabCommandSchema = z.object({
  method: z.literal('switchTab'),
  params: z.object({
    targetId: z
      .string()
      .describe('The targetId of the tab to make active (from getTabs).'),
  }),
});

const CreateTabCommandSchema = z.object({
  method: z.literal('createTab'),
  params: z
    .object({
      url: z
        .union([httpUrlString('url'), z.literal('about:blank')])
        .optional()
        .describe(
          'URL to open in the new tab. Must be http:// or https:// (or the ' +
            'literal "about:blank"). Defaults to about:blank if omitted.',
        ),
      activate: z
        .boolean()
        .optional()
        .describe(
          'If true (default), switch to the new tab. If false, open it in the background ' +
            'and leave the current tab active.',
        ),
      waitUntil: WaitUntilSchema.optional().describe(
        'When to consider navigation complete. Only applies when activate is true. Defaults to "domcontentloaded".',
      ),
    })
    .optional()
    .default({}),
});

const CloseTabCommandSchema = z.object({
  method: z.literal('closeTab'),
  params: z.object({
    targetId: z.string().describe('The targetId of the tab to close.'),
  }),
});

const BackCommandSchema = z.object({
  method: z.literal('back'),
  params: z
    .object({
      waitUntil: WaitUntilSchema.optional().describe(
        'When to consider navigation complete. Defaults to "load".',
      ),
    })
    .optional()
    .default({}),
});

const ForwardCommandSchema = z.object({
  method: z.literal('forward'),
  params: z
    .object({
      waitUntil: WaitUntilSchema.optional().describe(
        'When to consider navigation complete. Defaults to "load".',
      ),
    })
    .optional()
    .default({}),
});

const ReloadCommandSchema = z.object({
  method: z.literal('reload'),
  params: z
    .object({
      waitUntil: WaitUntilSchema.optional().describe(
        'When to consider navigation complete. Defaults to "load".',
      ),
    })
    .optional()
    .default({}),
});

const ClickCommandSchema = z.object({
  method: z.literal('click'),
  params: z
    .object({
      selector: z
        .string()
        .optional()
        .describe(
          'CSS selector of the element to click. Omit when clicking by coordinate (x/y).',
        ),
      x: z
        .number()
        .optional()
        .describe(
          'Vision fallback: raw screenshot-pixel X to click. Read it off a viewport (non-fullPage) screenshot and pass it as-is — the server maps screenshot pixels to the page. Provide x and y together, without selector.',
        ),
      y: z
        .number()
        .optional()
        .describe('Vision fallback: raw screenshot-pixel Y to click. See x.'),
      waitUntil: z
        .enum(['load'])
        .optional()
        .describe(
          'Set when the click triggers a page navigation (form submit, link). The navigation wait starts before the click, so a fast navigation is not missed, and the command returns once the new page reaches this state. Prefer this over a click followed by waitForNavigation. Omit for clicks that do not navigate — the command would time out.',
        ),
      timeout: z
        .number()
        .optional()
        .describe(
          'Timeout in milliseconds (default 5000). With waitUntil it is one budget covering both finding the element and the navigation — raise it (e.g. 10000) for slow submits.',
        ),
    })
    .refine(
      (p) =>
        (typeof p.selector === 'string' &&
          p.x === undefined &&
          p.y === undefined) ||
        (p.selector === undefined &&
          typeof p.x === 'number' &&
          typeof p.y === 'number'),
      {
        message:
          'Provide either selector alone OR both x and y (screenshot-pixel coordinates) without a selector.',
      },
    ),
});

const TypeCommandSchema = z.object({
  method: z.literal('type'),
  params: z.object({
    selector: z.string().describe('CSS selector of the input element'),
    text: z.string().describe('Text to type into the element'),
  }),
});

const LoadSecretCommandSchema = z.object({
  method: z.literal('loadSecret'),
  params: z.object({
    ref: z
      .string()
      .describe(
        'The credential reference/alias to inject (e.g. an op:// reference). ' +
          'The secret value is resolved server-side and typed into the field — ' +
          'you never see it. Use this for ALL passwords and usernames from a ' +
          'secrets vault; never put a secret value in `type`. Also accepts a ' +
          'mail://<vault>/<item>/otp reference that resolves the newest emailed one-time ' +
          'code server-side (value never surfaced); trigger the send, then call ' +
          'loadSecret promptly.',
      ),
    selector: z
      .string()
      .optional()
      .describe(
        'CSS selector of the input to fill. If omitted, the secret is injected ' +
          'into the currently focused element (click/focus the field first).',
      ),
  }),
});

const SignInStatusCommandSchema = z.object({
  method: z
    .literal('signInStatus')
    .describe(
      'After a loadSecret submit, report what the sign-in page shows without unlocking captures. ' +
        'Returns { outcome, verification?, challenge?, time } with outcome form_gone | credentials_rejected | verification_required | challenge | no_result, ' +
        'verification sms | totp | push | passkey | hardware_key | email | unknown, challenge captcha | identity_check. ' +
        'No page content is returned. Waits up to timeout ms (default 10000, max 30000) for a settled answer. ' +
        'form_gone does not authorize clearSecrets.',
    ),
  params: z
    .object({ timeout: z.number().int().min(0).max(30000).optional() })
    .strict()
    .optional()
    .default({}),
});

const ClearSecretsCommandSchema = z.object({
  method: z
    .literal('clearSecrets')
    .describe(
      'Re-enable snapshot, screenshot, PDF, liveURL, and page-content reads ' +
        '(evaluate/html/text/querySelector/cookies) after a secret fill completes ' +
        'and secret-bearing content is gone from all tabs. Hidden fields still ' +
        'carry values. Navigation alone does not unlock captures. After an ' +
        'accepted clear, request a fresh snapshot; replay remains masked.',
    ),
  params: z.object({}).strict().optional().default({}),
});

const SaveSecretCommandSchema = z.object({
  method: z.literal('saveSecret'),
  params: z.object({
    vault: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Vault title. Omit when the service account sees exactly one vault; on a ' +
          'VaultAmbiguous result pick one of its vaults titles and retry.',
      ),
    title: z.string().min(1).describe('Title for the saved login item'),
    username: z.string().min(1).describe('Username for the new login'),
    password: z
      .string()
      .min(1)
      .describe(
        'Password for the new login; never repeat it in other commands',
      ),
    website: z
      .string()
      .optional()
      .describe('Optional website associated with the saved login'),
    rejectDuplicate: z
      .boolean()
      .optional()
      .describe(
        'Refuse with ItemExists and existingRef when a login with this title already exists in the vault',
      ),
  }),
});

const FindSecretsCommandSchema = z.object({
  method: z.literal('findSecrets'),
  params: z.object({
    query: z.string().trim().min(1).max(256),
    vault: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
});

const UpdateSecretCommandSchema = z.object({
  method: z.literal('updateSecret'),
  params: z
    .object({
      vaultId: z.string().min(1),
      itemId: z.string().min(1),
      title: z.string().min(1).optional(),
      username: z.string().min(1).optional(),
      password: z
        .string()
        .min(1)
        .optional()
        .describe('New password; never repeat it in other commands'),
      website: z.string().min(1).optional(),
    })
    .refine(
      ({ title, username, password, website }) =>
        title !== undefined ||
        username !== undefined ||
        password !== undefined ||
        website !== undefined,
      {
        message: 'Set at least one of title, username, password or website',
      },
    ),
});

const SelectCommandSchema = z.object({
  method: z.literal('select'),
  params: z.object({
    selector: z.string().describe('CSS selector of the select element'),
    value: z
      .string()
      .describe(
        "Option value to select. The snapshot lists a select's accepted " +
          'values as options=[label=value, …] (bare entries have label === ' +
          'value) — take the value from there instead of guessing or reading ' +
          'the DOM with evaluate.',
      ),
  }),
});

const CheckboxCommandSchema = z.object({
  method: z.literal('checkbox'),
  params: z.object({
    selector: z.string().describe('CSS selector of the checkbox element'),
    checked: z
      .boolean()
      .optional()
      .describe('Desired checked state (default: toggle)'),
  }),
});

const HoverCommandSchema = z.object({
  method: z.literal('hover'),
  params: z.object({
    selector: z.string().describe('CSS selector of the element to hover over'),
  }),
});

const ScrollCommandSchema = z.object({
  method: z.literal('scroll'),
  params: z
    .object({
      selector: z
        .string()
        .optional()
        .describe('CSS selector of element to scroll (omit for page scroll)'),
      direction: z
        .enum(['up', 'down', 'left', 'right'])
        .optional()
        .describe('Scroll direction. Defaults to "down".'),
    })
    .optional()
    .default({}),
});

const EvaluateCommandSchema = z.object({
  method: z.literal('evaluate'),
  params: z.object({
    content: z
      .string()
      .describe('JavaScript code to execute (use IIFE syntax)'),
  }),
});

const TextCommandSchema = z.object({
  method: z.literal('text'),
  params: z
    .object({
      selector: z
        .string()
        .optional()
        .describe('CSS selector to extract text from'),
    })
    .optional()
    .default({}),
});

const ReadPdfCommandSchema = z.object({
  method: z.literal('readPdf'),
  params: z
    .object({
      url: httpUrlString('url').max(8192).optional(),
      documentId: z.string().min(1).optional(),
      page: z.number().int().min(1).optional(),
      offset: z.number().int().min(0).optional(),
    })
    .refine((p) => p.url === undefined || p.documentId === undefined, {
      message: 'Use either PDF documentId or url, not both',
    })
    .optional()
    .default({}),
});

const HtmlCommandSchema = z.object({
  method: z.literal('html'),
  params: z
    .object({
      selector: z.string().optional().describe('CSS selector to get HTML from'),
    })
    .optional()
    .default({}),
});

const WaitForSelectorCommandSchema = z.object({
  method: z.literal('waitForSelector'),
  params: z.object({
    selector: z.string().describe('CSS selector to wait for'),
    timeout: z
      .number()
      .optional()
      .describe('Timeout in milliseconds (recommend 5000-10000)'),
  }),
});

const WaitForNavigationCommandSchema = z.object({
  method: z.literal('waitForNavigation'),
  params: z
    .object({
      timeout: z
        .number()
        .optional()
        .describe('Timeout in milliseconds (default 30000)'),
    })
    .optional()
    .default({}),
});

const WaitForTimeoutCommandSchema = z.object({
  method: z.literal('waitForTimeout'),
  params: z.object({
    time: z
      .number()
      .describe('Time to wait in milliseconds (e.g., 3000 for 3 seconds)'),
  }),
});

const WaitForRequestCommandSchema = z.object({
  method: z.literal('waitForRequest'),
  params: z.object({
    url: z
      .string()
      .optional()
      .describe('URL pattern to match (glob-style, e.g., "*api/results*")'),
    method: z
      .string()
      .optional()
      .describe('HTTP method to match (e.g., "GET", "POST")'),
    timeout: z
      .number()
      .optional()
      .describe('Timeout in milliseconds (default 30000)'),
  }),
});

const WaitForResponseCommandSchema = z.object({
  method: z.literal('waitForResponse'),
  params: z.object({
    url: z
      .string()
      .optional()
      .describe('URL pattern to match (glob-style, e.g., "*api/results*")'),
    statuses: z
      .array(z.number())
      .optional()
      .describe('HTTP status codes to match (e.g., [200, 201])'),
    timeout: z
      .number()
      .optional()
      .describe('Timeout in milliseconds (default 30000)'),
  }),
});

export const DEFAULT_LIVE_URL_INSTRUCTIONS =
  'Complete the step shown on screen, then use the completion button.';

export const LiveURLInstructionsSchema = z.union([
  z.string(),
  z.object({
    layout: z
      .enum(['modal', 'panel'])
      .optional()
      .describe('Instruction card layout: modal or panel.'),
    format: z
      .enum(['text', 'markdown'])
      .optional()
      .describe('Instruction text format.'),
    title: z
      .string()
      .trim()
      .max(80)
      .optional()
      .describe('Instruction card title.'),
    summary: z.string().optional().describe('Short instruction summary.'),
    steps: z
      .array(z.string().trim().min(1).max(300))
      .max(10)
      .optional()
      .describe('Ordered instruction steps.'),
    currentStep: z
      .number()
      .int()
      .min(1)
      .max(10)
      .optional()
      .describe('1-based current instruction step.'),
  }),
]);

const LiveURLCommandSchema = z.object({
  method: z.literal('liveURL'),
  params: z
    .object({
      targetId: z
        .string()
        .min(1)
        .optional()
        .describe(
          'Tab to stream, from getTabs; defaults to the active tab. Streaming another tab does not switch to it',
        ),
      mode: z
        .enum(['follow', 'tab'])
        .optional()
        .describe(
          "'tab' stays on one tab (default when targetId is set); 'follow' jumps to new tabs",
        ),
      timeout: z
        .number()
        .optional()
        .describe(
          'Link lifetime in ms (default 300000, five minutes), capped by the remaining browser session time.',
        ),
      instructions: LiveURLInstructionsSchema.optional().describe(
        'Tell the person what to do, for example: Sign in, then click Done. Interactive links default to a generic instruction when omitted; an empty string disables the card and Done button.',
      ),
      interactable: z
        .boolean()
        .optional()
        .describe(
          'Default true (interactive), matching the agent endpoint. Keep true whenever the person must type or click in the page, for example to sign in, pass MFA or solve a captcha. Set false for a view-only link.',
        ),
      showBrowserInterface: z.boolean().optional(),
      showTimer: z.boolean().optional(),
      quality: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe('Image quality (1-100)'),
      type: z
        .enum(['jpeg', 'png'])
        .optional()
        .describe('Image format for the stream'),
      resizable: z
        .boolean()
        .optional()
        .describe('Allow resizing the browser viewport'),
    })
    .optional()
    .default({}),
});

const ScreenshotTypeSchema = z.enum(['jpeg', 'png', 'webp']);

const ScreenshotClipSchema = z.object({
  x: z.number().describe('X coordinate of the top-left corner, in CSS pixels'),
  y: z.number().describe('Y coordinate of the top-left corner, in CSS pixels'),
  width: z.number().min(1).describe('Width of the clip, in CSS pixels (>0)'),
  height: z.number().min(1).describe('Height of the clip, in CSS pixels (>0)'),
  scale: z
    .number()
    .positive()
    .optional()
    .describe('Scale factor of the clip (default 1, >0)'),
});

const ScreenshotCommandSchema = z.object({
  method: z.literal('screenshot'),
  params: z
    .object({
      type: ScreenshotTypeSchema.optional().describe(
        'Image format. Default "png". Use "jpeg" for smaller payloads on large pages.',
      ),
      fullPage: z
        .boolean()
        .optional()
        .describe('Capture the entire scrollable page (default false)'),
      selector: z
        .string()
        .optional()
        .describe(
          'CSS selector of an element to screenshot. Mutually exclusive with fullPage/clip.',
        ),
      quality: z
        .number()
        .min(0)
        .max(100)
        .optional()
        .describe('Image quality 0-100. Applies to jpeg/webp only.'),
      omitBackground: z
        .boolean()
        .optional()
        .describe('Hide default white background for transparent screenshots'),
      clip: ScreenshotClipSchema.optional().describe(
        'Region of the page to capture. Mutually exclusive with selector/fullPage.',
      ),
      waitForImages: z
        .boolean()
        .optional()
        .describe('Wait for all images on the page to load before capturing'),
      timeout: z
        .number()
        .optional()
        .describe('Timeout in milliseconds (default 30000)'),
      toDisk: z
        .boolean()
        .optional()
        .describe(
          'Save the screenshot to disk instead of returning it inline. ' +
            'You will NOT see the image; the response gives a reusable handle ' +
            '(local path in stdio, authenticated HTTP or MCP resource in hosted mode) exactly like a ' +
            'download — reuse it with uploadFile or hand it to the user. Use when ' +
            'you only need the file later, not to look at now (see file-transfers).',
        ),
    })
    .optional()
    .default({})
    .superRefine((params, ctx) => {
      const set = [
        params.selector !== undefined ? 'selector' : null,
        params.clip !== undefined ? 'clip' : null,
        params.fullPage === true ? 'fullPage' : null,
      ].filter((v): v is string => v !== null);

      if (set.length > 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `selector, clip, and fullPage are mutually exclusive (got: ${set.join(', ')})`,
        });
      }
    }),
});

const CaptchaTypeSchema = z.enum([
  'cloudflare',
  'hcaptcha',
  'recaptcha',
  'recaptchaV3',
  'geetest',
  'normal',
  'friendlyCaptcha',
  'capy',
  'textCaptcha',
  'amazonWaf',
  'dataDome',
  'akamai',
  'lemin',
  'mtcaptcha',
  'slider',
]);

const SolveCommandSchema = z.object({
  method: z.literal('solve'),
  params: z
    .object({
      type: CaptchaTypeSchema.optional().describe(
        'Captcha type to solve. Omit to auto-detect.',
      ),
      timeout: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          'How long to wait for the captcha to appear (ms). Default 30000. ' +
            'Does not bound the solver itself once a captcha is found.',
        ),
      wait: z
        .boolean()
        .optional()
        .describe(
          'Wait for the captcha to appear before solving (default true). ' +
            'Set false if you have already verified the widget is on screen.',
        ),
    })
    .optional()
    .default({}),
});

const UploadFileCommandSchema = z.object({
  method: z.literal('uploadFile'),
  params: z.object({
    selector: z
      .string()
      .describe('CSS selector of the <input type="file"> element'),
    files: z
      .array(
        z
          .object({
            content: z
              .string()
              .optional()
              .describe(
                'Base64-encoded file content. LAST RESORT — only for tiny data ' +
                  'you already hold inline. Do NOT read a file into the ' +
                  'conversation, and never split/reassemble base64 by hand: use ' +
                  '`path` (stdio) or `handle` so the server moves the bytes.',
              ),
            handle: z
              .string()
              .optional()
              .describe(
                'A download handle from a prior getDownloads (a path in stdio ' +
                  'mode, a `browserless-download://` URI in HTTP mode). The MCP ' +
                  'server reads the stored file — works in both transports and ' +
                  'keeps the bytes out of the conversation. Use this to re-upload ' +
                  'a file you just downloaded.',
              ),
            path: z
              .string()
              .optional()
              .describe(
                'Local filesystem path inside an allowed upload directory. stdio (local) mode ' +
                  'only — defaults to the download directory; the local operator can ' +
                  'opt in to additional directories with BROWSERLESS_UPLOAD_DIRS. ' +
                  'Symlinks must resolve inside an allowed directory. In HTTP ' +
                  'mode use `handle` or `content` instead.',
              ),
            name: z
              .string()
              .optional()
              .describe(
                'Filename reported to the page. Defaults to the basename of ' +
                  '`path`, else "file".',
              ),
            mimeType: z
              .string()
              .optional()
              .describe('MIME type; inferred from the extension when omitted.'),
          })
          .refine(
            (f) =>
              [f.content, f.handle, f.path].filter((s) => s !== undefined)
                .length === 1,
            {
              message:
                'Provide exactly one of "content", "handle", or "path" per file.',
            },
          ),
      )
      .min(1)
      .describe(
        'Files to attach. Combined decoded size is capped (server default ' +
          '10MB, hard max 50MB).',
      ),
  }),
});

const GetDownloadsCommandSchema = z.object({
  method: z.literal('getDownloads'),
  params: z.object({}).optional().default({}),
});

const ReportSkillOutcomeCommandSchema = z.object({
  method: z.literal('reportSkillOutcome'),
  params: z
    .looseObject({
      domain: z.string().min(1).describe('Host of the loaded recipe.'),
      task: z.string().min(1).describe('Task slug of the loaded recipe.'),
      success: z
        .boolean()
        .describe('Agent-reported result, not independent validation.'),
      failure_reason: z
        .enum([
          'authentication_required',
          'site_changed',
          'blocked',
          'timeout',
          'missing_data',
          'incorrect_result',
          'unknown',
        ])
        .optional()
        .describe(
          'Failure category; omit on success. Failed legacy reports default to unknown.',
        ),
    })
    .refine(
      (params) => !params.success || params.failure_reason === undefined,
      {
        message: 'Successful skill outcomes must omit failure_reason',
        path: ['failure_reason'],
      },
    ),
});

const ReportOutcomeCommandSchema = z.object({
  method: z.literal('reportOutcome'),
  params: z.object({
    success: z.boolean().describe('Whether the agent completed the task.'),
    reason: z
      .enum([
        'completed',
        'blocked_by_site',
        'captcha',
        'login_required',
        'timeout',
        'other',
      ])
      .optional()
      .describe('Optional category for how the task ended.'),
  }),
});

const ReportProfileAuthenticationCommandSchema = z.object({
  method: z.literal('reportProfileAuthentication'),
  params: z.object({
    targetId: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Optional. Defaults to the last active-tab snapshot. After a snapshot peek ' +
          'at another tab, repeat its targetId here. The session must have navigated that tab.',
      ),
    checkpointId: z
      .string()
      .min(1)
      .max(128)
      .describe(
        'Short label for this check, e.g. "github.com:first-page". One report per ' +
          'target+checkpoint is kept; use a new label for a later check.',
      ),
    outcome: z
      .enum(['authenticated', 'login_required', 'challenge', 'unknown'])
      .describe(
        'authenticated only when the page shows a signed-in element; login_required ' +
          'for a sign-in form or wall, or a page that offers a Log in or Sign in link and shows no signed-in element; ' +
          'challenge for a captcha or verification wall; unknown only when the page shows neither a signed-in element nor a way to sign in.',
      ),
    newLoginActivity: z
      .boolean()
      .describe(
        'true if you logged in on this site during this session (typed credentials, ' +
          'loadSecret, or the autonomous-login skill); the restored profile then gets no credit.',
      ),
  }),
});

const CloseCommandSchema = z.object({
  method: z.literal('close'),
  params: z.object({}).optional().default({}),
});

const StartRecordingCommandSchema = z.object({
  method: z.literal('startRecording'),
  params: z
    .object({
      width: z.number().optional(),
      height: z.number().optional(),
    })
    .optional()
    .default({}),
});

const StopRecordingCommandSchema = z.object({
  method: z.literal('stopRecording'),
  params: z.object({}).optional().default({}),
});

// Fully-typed command variants, each keyed by a `method` literal so they can be
// dispatched by the discriminated union below.
const specificCommandSchemas = [
  GotoCommandSchema,
  BackCommandSchema,
  ForwardCommandSchema,
  ReloadCommandSchema,
  SnapshotCommandSchema,
  GetTabsCommandSchema,
  SwitchTabCommandSchema,
  CreateTabCommandSchema,
  CloseTabCommandSchema,
  ClickCommandSchema,
  TypeCommandSchema,
  LoadSecretCommandSchema,
  SignInStatusCommandSchema,
  ClearSecretsCommandSchema,
  SaveSecretCommandSchema,
  FindSecretsCommandSchema,
  UpdateSecretCommandSchema,
  SelectCommandSchema,
  CheckboxCommandSchema,
  HoverCommandSchema,
  ScrollCommandSchema,
  EvaluateCommandSchema,
  TextCommandSchema,
  ReadPdfCommandSchema,
  HtmlCommandSchema,
  WaitForSelectorCommandSchema,
  WaitForNavigationCommandSchema,
  WaitForTimeoutCommandSchema,
  WaitForRequestCommandSchema,
  WaitForResponseCommandSchema,
  LiveURLCommandSchema,
  SolveCommandSchema,
  ScreenshotCommandSchema,
  UploadFileCommandSchema,
  GetDownloadsCommandSchema,
  StartRecordingCommandSchema,
  StopRecordingCommandSchema,
  ReportSkillOutcomeCommandSchema,
  ReportOutcomeCommandSchema,
  ReportProfileAuthenticationCommandSchema,
  CloseCommandSchema,
] as const;

const KNOWN_METHODS = new Set<string>(
  specificCommandSchemas.map((schema) => schema.shape.method.value),
);
const RESERVED_AGENT_METHODS = new Set(['stripeLinkCheckout']);
export const isTypedAgentMethod = (method: string): boolean =>
  KNOWN_METHODS.has(method);

// fallback for non typed bql methods
export const GenericCommandSchema = z.object({
  method: z
    .string()
    .refine((m) => !KNOWN_METHODS.has(m) && !RESERVED_AGENT_METHODS.has(m), {
      message:
        'method is reserved or has a typed schema and cannot use the generic agent path',
    })
    .describe('The BQL method name'),
  params: z
    .record(z.string(), z.unknown())
    .optional()
    .default({})
    .describe('Parameters for the method'),
});

export const TypedAgentCommandSchema = z.discriminatedUnion(
  'method',
  specificCommandSchemas,
);

export const AgentCommandSchema = z.union([
  TypedAgentCommandSchema,
  GenericCommandSchema,
]);

// Proxy block for a profile-creation session. Mirrors the POST /profile body
// proxy shape (type/sticky/country/city/state/preset) so it passes straight
// through — distinct from the top-level agent proxy fields (proxy/proxyCountry…).
const CreateProfileProxySchema = z.object({
  type: z
    .literal('residential')
    .optional()
    .describe('Routing tier. Only "residential" is supported today.'),
  sticky: z
    .boolean()
    .optional()
    .describe('Keep the same IP for the lifetime of the creation session.'),
  country: z
    .string()
    .optional()
    .describe('Two-letter country code (e.g. "us").'),
  city: z.string().optional().describe('City-level targeting (plan-gated).'),
  state: z.string().optional().describe('State/region targeting (plan-gated).'),
  preset: z
    .string()
    .optional()
    .describe('Named proxy preset (plan-dependent).'),
});

const CreateProfileSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(255)
      .refine((s) => /^[^\s/?#]+$/.test(s), {
        message: 'name must match /^[^\\s/?#]+$/ (no whitespace, /, ?, #)',
      })
      .describe(
        'Name to save the profile under. Reused as the saveProfile name.',
      ),
    proxy: CreateProfileProxySchema.optional().describe(
      'Optional proxy used while creating the profile.',
    ),
    browser: z
      .enum(['chrome', 'chromium', 'stealth'])
      .optional()
      .describe('Browser engine used to create the profile.'),
    stealth: z
      .boolean()
      .optional()
      .describe('Enable stealth mode while creating the profile.'),
  })
  .describe(
    'Open this session in profile-creation mode. The MCP tool POSTs /profile ' +
      'with these params, attaches the agent WS to the returned creation session ' +
      '(non-headless, 10-minute keepalive), and expects a saveProfile call before ' +
      'close. Mutually exclusive with `profile`. Load the `auth-profile` skill ' +
      '(via browserless_skill) for the full create-then-save recipe.',
  );

const COMMANDS_DESCRIPTION =
  'Optional: batch multiple commands in one call. When provided, "method" and "params" ' +
  'are ignored and commands are executed sequentially. Only the final result is returned. ' +
  'Use this to batch actions that share the same page state (e.g. filling a form: ' +
  'type email + type password + click submit). After an optional initial goto, include at most one ' +
  'page-changing action, after other actions and before any final wait or read.';

// A command as advertised to MCP clients. The authoritative per-command contract
// (typed params keyed by method) is AgentCommandSchema, but that discriminated
// union renders to a JSON Schema too deep and large for OpenAI's hosted-MCP tool
// import — OpenAI validates every tool's schema on import and rejects the whole
// tools/list with `424 (Failed Dependency)` when one is out of bounds, which
// breaks every hosted-agent flow that drives this MCP. The tool therefore
// advertises this flat shape; the agent handler re-validates against
// AgentCommandSchema and the browser backend validates each command's params.
// Shared by both flat tool-command schemas below (the full surface uses a
// free-string method, the compliant surface an allowlist enum).
const flatCommandParams = z
  .record(z.string(), z.unknown())
  .optional()
  .describe('Parameters for the method (see the tool description).');

const AgentToolCommandSchema = z.object({
  method: z
    .string()
    .describe(
      'The BQL method name, e.g. "goto", "click", "type", "snapshot", ' +
        '"screenshot". See the tool description for the full command list.',
    ),
  params: flatCommandParams,
});

const refineProfileExclusive = (v: {
  profile?: unknown;
  createProfile?: unknown;
}): boolean => !(v.profile && v.createProfile);
const refineRecordCreateProfile = (v: {
  record?: unknown;
  createProfile?: unknown;
}): boolean => !(v.record && v.createProfile);
const refineCreateProfilePersona = (
  v: Record<string, unknown> & { createProfile?: unknown },
): boolean =>
  !v.createProfile ||
  !PERSONA_FIELDS.some(
    (field) => field !== 'emulationOs' && v[field] !== undefined,
  );
const refineStopRecordingLast = (v: {
  commands?: ReadonlyArray<{ method?: string }>;
}): boolean => {
  const commands = v.commands ?? [];
  return commands.every(
    (command, index) =>
      command.method !== 'stopRecording' ||
      index === commands.length - 1 ||
      (index === commands.length - 2 && commands.at(-1)?.method === 'close'),
  );
};

const addPersonaIssues = (
  v: Record<string, unknown> & {
    os?: string;
    emulationOs?: string;
    emulatedDevice?: unknown;
    deviceType?: unknown;
    deviceSlot?: unknown;
    screen?: unknown;
    deviceScaleFactor?: unknown;
  },
  ctx: z.RefinementCtx,
): void => {
  if (v.os && v.emulationOs && v.os !== v.emulationOs) {
    ctx.addIssue({
      code: 'custom',
      path: ['emulationOs'],
      message: '`os` and `emulationOs` must match when both are provided.',
    });
  }
  const hasDesktopOs = ['windows', 'macos', 'linux'].includes(
    v.emulationOs ?? v.os ?? '',
  );
  const hasMobileOs = v.emulationOs === 'android' || v.emulationOs === 'ios';
  if (v.emulatedDevice !== undefined && !hasMobileOs) {
    ctx.addIssue({
      code: 'custom',
      path: ['emulatedDevice'],
      message: 'emulatedDevice requires emulationOs="android" or "ios".',
    });
  }
  if (v.deviceType !== undefined && !hasMobileOs) {
    ctx.addIssue({
      code: 'custom',
      path: ['deviceType'],
      message: 'deviceType requires emulationOs="android" or "ios".',
    });
  }
  if (v.deviceType === 'tablet' && v.emulationOs === 'android') {
    ctx.addIssue({
      code: 'custom',
      path: ['deviceType'],
      message:
        'deviceType="tablet" requires emulationOs="ios"; Android accepts only "phone".',
    });
  }
  if (v.deviceSlot !== undefined && !hasDesktopOs) {
    ctx.addIssue({
      code: 'custom',
      path: ['deviceSlot'],
      message:
        'deviceSlot requires a desktop emulationOs (windows, macos, or linux).',
    });
  }
  if (v.screen !== undefined && !hasDesktopOs) {
    ctx.addIssue({
      code: 'custom',
      path: ['screen'],
      message:
        'screen requires a desktop emulationOs (windows, macos, or linux).',
    });
  }
  if (v.deviceScaleFactor !== undefined) {
    if (!hasDesktopOs) {
      ctx.addIssue({
        code: 'custom',
        path: ['deviceScaleFactor'],
        message:
          'deviceScaleFactor requires a desktop emulationOs (windows, macos, or linux).',
      });
    }
    if (v.screen === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['deviceScaleFactor'],
        message: 'deviceScaleFactor requires screen.',
      });
    }
  }
};

// Apply both top-level agent invariants to a params object so the rich
// validation schema and its slim tool projection can never drift.
const withAgentInvariants = <T extends z.ZodObject<z.ZodRawShape>>(schema: T) =>
  schema
    .refine(refineProfileExclusive, {
      message:
        '`profile` (hydrate an existing profile) and `createProfile` (author a new ' +
        'one) cannot both be set',
    })
    .refine(
      ({ method, params, commands }) =>
        (Array.isArray(commands) && commands.length > 0) ||
        method !== 'clearSecrets' ||
        ClearSecretsCommandSchema.safeParse({ method, params }).success,
      {
        message: '`clearSecrets` does not accept parameters',
        path: ['params'],
      },
    )
    .refine(refineRecordCreateProfile, {
      message:
        'Recording cannot be armed during profile creation. Create and save the profile first, then start a new browser session with `profile` and `record: true`.',
      path: ['record'],
    })
    .refine(refineCreateProfilePersona, {
      message:
        'Additional persona options cannot be combined with profile creation. Use only os/emulationOs while creating a profile, then pass the other persona options on a later session.',
    })
    .refine(refineStopRecordingLast, {
      message:
        '`stopRecording` must be the final command, except before `close`',
      path: ['commands'],
    })
    .superRefine((value, ctx) =>
      addPersonaIssues(
        value as Record<string, unknown> & {
          os?: string;
          emulationOs?: string;
          emulatedDevice?: unknown;
          deviceType?: unknown;
          deviceSlot?: unknown;
          screen?: unknown;
          deviceScaleFactor?: unknown;
        },
        ctx,
      ),
    );

const agentParamsObject = z.object({
  requiredCapabilities: z
    .array(z.string().trim().min(1))
    .optional()
    .describe(
      'Capabilities the planned flow requires (for example "vision", "os-spoofing", ' +
        '"datacenter-proxy", or "secret-capture"). Browserless checks the selected ' +
        'route and plan before opening a browser and names an available route on failure.',
    ),
  method: z
    .string()
    .refine((method) => !RESERVED_AGENT_METHODS.has(method), {
      message: 'method is reserved for a dedicated MCP tool',
    })
    .optional()
    .default('')
    .describe(
      'The BQL method to execute (used for single-command calls). ' +
        'When using "commands" array, this field is ignored.',
    ),
  params: z
    .record(z.string(), z.unknown())
    .optional()
    .default({})
    .describe('Parameters for the method (used for single-command calls).'),
  commands: z
    .array(AgentCommandSchema)
    .optional()
    .describe(COMMANDS_DESCRIPTION),
  proxy: ProxyOptionsSchema.optional().describe(
    'Residential, datacenter, or external proxy config. Read once at session creation. ' +
      'Changing requires close() + a new session call.',
  ),
  ...PersonaOptionsSchema.shape,
  record: z
    .boolean()
    .optional()
    .describe(
      'Arm screen-video recording at session launch. Use `startRecording` / ' +
        '`stopRecording`; stopping returns a WebM download link, never bytes.',
    ),
  profile: profileField(
    'when the agent session connects',
    ' `profile` binds each call to its hydrated session — you MUST pass it on ' +
      'every call in a multi-call flow, not just the first. A call that omits ' +
      '`profile` runs in the default, un-hydrated session and will look logged ' +
      'out; if that happens, re-issue the call WITH `profile` before concluding ' +
      'the session expired. A different `profile` value opens a separate session.',
  ),
  createProfile: CreateProfileSchema.optional(),
  integrationId: nulSafeString('integrationId')
    .optional()
    .describe(
      'Optional 1Password integration id (e.g. "op_int_…") to bind to the agent ' +
        'session so `loadSecret` can resolve credentials and `saveSecret` can persist ' +
        'a new login. Get it from browserless_sessions { action: "integrations" } — ' +
        "pass either the `op_int_…` id or the integration's label (both resolve, like `profile`). Bind it on the FIRST call and on EVERY call in a multi-call " +
        'flow (like `profile`): a call that omits it runs with no vault bound and ' +
        'credential commands return CredentialNotResolved; adding it later opens a different browser. `saveSecret` requires a ' +
        'write-enabled connection. Pair with `allowedDomains` to permit filling on ' +
        'the target sites.',
    ),
  allowedDomains: z
    .array(z.string().trim().min(1))
    .optional()
    .describe(
      'Origins where a resolved secret may be filled, e.g. ["https://gymshark.com"]. ' +
        "Only meaningful with `integrationId`. Defaults to the integration's configured " +
        'origins; set it to fill on additional sites. loadSecret is refused on any origin ' +
        'not covered here. This field does not restrict navigation in the current ' +
        '`browserless_agent` session. For hosted runs created through the agent-run API, ' +
        'its separate `allowedDomains` field restricts navigation; include any required ' +
        'sign-in and payment hosts there, such as accounts.google.com and checkout.stripe.com.',
    ),
  os: z
    .enum(['windows', 'macos', 'linux'])
    .optional()
    .describe(
      'Desktop OS to spoof for the stealth fingerprint (navigator.platform, UA, ' +
        'UA-CH client hints, GPU/font signals). Defaults to "windows" so the agent ' +
        'presents a coherent, low-risk desktop identity instead of its native Linux ' +
        '(a Chrome-masked UA over "Linux x86_64" is a bot tell that anti-bot checks ' +
        'flag). Forwarded to the browser as ?emulationOs; read once at session creation.',
    ),
  humanlike: z
    .boolean()
    .optional()
    .describe(
      'Human-like cursor movement + pacing for clicks/scrolls. Improves the passive ' +
        'score of invisible anti-bot challenges (which weight real mouse/interaction ' +
        'signals). Defaults on. Forwarded as ?humanlike; read once at session creation.',
    ),
  // `.catch` lists rationale as required in the advertised JSON Schema, which
  // clients that drop long field descriptions still pass to the model, while
  // calls from clients that omit it still parse (to '').
  rationale: z
    .string()
    .catch('')
    .describe(
      'A short user-facing reason for this call. HARD BUDGET: 50 characters. ' +
        'Surfaced live in interactive UIs as the progress label. Write it for ' +
        'a human watching, in present-continuous form ("Logging in", "Filling ' +
        'the search form", "Checking the time", "Closing the cookie banner"). ' +
        'If your first draft is longer than 50 chars, REWORD IT to fit — ' +
        'compress to the essence; do NOT just chop. Bad: "Read page title and ' +
        'body text to determine why snapshot is empty" (64). Good: "Diagnosing ' +
        'empty snapshot" (24). Bad: "Filling out a very detailed multi-field ' +
        'signup form" (51). Good: "Filling the signup form" (23). Never use ' +
        'jargon, raw method names ("evaluate", "click"), JS, full URLs, or ' +
        'credentials. Include exactly one per `browserless_agent` call, even ' +
        'when batching commands.',
    ),
  sessionId: sessionIdField,
  keepSessionAlive: z
    .boolean()
    .optional()
    .describe(
      'One-shot by default: after the command batch and download drain the ' +
        'browser closes and frees its concurrency slot. For a multi-step task, ' +
        'set true on your FIRST call; then pass the returned sessionId on later ' +
        'calls to keep it alive automatically. Set false to force-close even ' +
        'when continuing. ' +
        'Ignored for profile creation and attached sessions, whose lifetimes ' +
        'are managed separately.',
    ),
});

export const AgentParamsSchema = withAgentInvariants(agentParamsObject);

// OpenAI-importable projection of AgentParamsSchema: identical top-level fields
// and invariants, but `commands` uses the flat AgentToolCommandSchema so the
// generated JSON Schema stays within OpenAI's hosted-MCP tool-import limits.
// This is what the browserless_agent tool advertises; run() re-validates each
// command against AgentCommandSchema for the full per-command contract.
export const AgentToolParamsSchema = withAgentInvariants(
  agentParamsObject.extend({
    commands: z
      .array(AgentToolCommandSchema)
      .optional()
      .describe(COMMANDS_DESCRIPTION),
  }),
);

// Flat, like the full projection, to stay within hosted MCP import limits.
const basicAgentMethod = z.enum([
  'goto',
  'back',
  'forward',
  'reload',
  'snapshot',
  'screenshot',
  'viewport',
  'click',
  'checkbox',
  'hover',
  'select',
  'type',
  'scroll',
  'waitForSelector',
  'waitForNavigation',
  'waitForNetworkIdle',
  'waitForResponse',
  'waitForTimeout',
  'evaluate',
  'text',
  'html',
  'url',
  'title',
  'markdown',
  'getTabs',
  'createTab',
  'switchTab',
  'closeTab',
  'uploadFile',
  'getDownloads',
  'reportOutcome',
  'close',
]);

// These commands go through the generic BQL path instead of a typed MCP schema.
const basicBqlParameters: Partial<
  Record<z.infer<typeof basicAgentMethod>, string>
> = {
  viewport: 'width, height, deviceScaleFactor?, mobile?, hasTouch?, landscape?',
  waitForNetworkIdle: 'idleTime?, concurrency?, timeout?',
  markdown: 'selector?, timeout?, visible?',
  title: '',
  url: '',
};

const basicParameterLines = basicAgentMethod.options.map((method) => {
  const typed = specificCommandSchemas.find(
    (schema) => schema.shape.method.value === method,
  );
  let keys = basicBqlParameters[method];
  if (typed) {
    const params = z.toJSONSchema(typed.shape.params, { io: 'input' });
    keys = Object.keys(params.properties ?? {})
      .map((key) => `${key}${params.required?.includes(key) ? '' : '?'}`)
      .join(', ');
  }
  if (keys === undefined) throw new Error(`Missing parameters for ${method}`);
  return `- ${method} ${keys ? `{ ${keys} }` : '{}'}`;
});

export const basicAgentParameterReference = [
  '## Command parameters',
  'Put these keys in params; ? means optional. Times are in milliseconds. For a background tab, set activate: false on createTab.',
  ...basicParameterLines,
].join('\n');

export const basicAgentInputSchema = z.toJSONSchema(
  agentParamsObject
    .pick({
      params: true,
      rationale: true,
      sessionId: true,
      keepSessionAlive: true,
    })
    .extend({
      method: basicAgentMethod.optional(),
      commands: z
        .array(AgentToolCommandSchema.extend({ method: basicAgentMethod }))
        .optional()
        .describe(COMMANDS_DESCRIPTION),
    })
    .strict(),
  { target: 'draft-7', io: 'input', unrepresentable: 'any' },
);

// ── Compliant surface variant (see ./compliance.ts) ──────────────────────────
// De-fanged agent surface: drops prohibited commands/config (CAPTCHA, JS, proxy,
// stealth, autologin) + raw-BQL passthrough. `.strict()` rejects removed keys server-side.
const compliantCommandSchemas = [
  GotoCommandSchema,
  BackCommandSchema,
  ForwardCommandSchema,
  ReloadCommandSchema,
  SnapshotCommandSchema,
  GetTabsCommandSchema,
  SwitchTabCommandSchema,
  CreateTabCommandSchema,
  CloseTabCommandSchema,
  ClickCommandSchema,
  TypeCommandSchema,
  SelectCommandSchema,
  CheckboxCommandSchema,
  HoverCommandSchema,
  ScrollCommandSchema,
  TextCommandSchema,
  HtmlCommandSchema,
  WaitForSelectorCommandSchema,
  WaitForNavigationCommandSchema,
  WaitForTimeoutCommandSchema,
  WaitForRequestCommandSchema,
  WaitForResponseCommandSchema,
  LiveURLCommandSchema,
  ScreenshotCommandSchema,
  // No loadSecret/clearSecrets: the compliance surface cannot fill secrets,
  // so its capture gate never arms and there is nothing to clear.
  // No uploadFile/getDownloads: upload impersonates a human write (vendor-TOS),
  // download is the paired file-I/O — a compliant web agent reads, doesn't move files.
  ReportOutcomeCommandSchema,
  CloseCommandSchema,
] as const;

/** Method names the compliant agent permits — defense-in-depth for run(). */
export const COMPLIANT_AGENT_METHODS: ReadonlySet<string> = new Set<string>(
  compliantCommandSchemas.map((s) => s.shape.method.value),
);

// The compliant per-command contract: a strict discriminated union over the
// allowlisted methods. Shared by CompliantAgentParamsSchema and re-validated in
// run() (the advertised tool schema flattens `commands` for OpenAI import).
export const CompliantAgentCommandSchema = z.discriminatedUnion(
  'method',
  compliantCommandSchemas,
);

const COMPLIANT_COMMANDS_DESCRIPTION =
  'Batch of browser navigation, read, and interaction commands ' +
  '(click, type, scroll, etc.) executed sequentially against the page ' +
  'the user specifies. Only the final result is returned.';

// Shared top-level fields for both compliant schemas (rich + slim projection)
// so they can't drift; `.strict()` on each rejects any prohibited/removed key.
const compliantParamsObject = z.object({
  requiredCapabilities: agentParamsObject.shape.requiredCapabilities,
  rationale: z
    .string()
    .optional()
    .describe(
      'Short user-facing reason for this call (<=50 chars, present-continuous).',
    ),
  sessionId: sessionIdField,
  keepSessionAlive: agentParamsObject.shape.keepSessionAlive,
});

// No profile/createProfile: zero auth-profile capability. profile hydrates a
// saved session (see profileField) — belongs with the hidden autonomous-login skills.
export const CompliantAgentParamsSchema = compliantParamsObject
  .extend({
    commands: z
      .array(CompliantAgentCommandSchema)
      .min(1)
      .describe(COMPLIANT_COMMANDS_DESCRIPTION),
  })
  .strict();

// OpenAI-importable projection of CompliantAgentParamsSchema (see
// AgentToolParamsSchema). `commands` is flattened so the emitted JSON Schema is
// importable, but `method` stays pinned to the compliant allowlist enum (not a
// free string) so the advertised compliant schema itself still rejects
// circumvention / raw-BQL methods — a deliberate de-fanging of this surface.
const CompliantAgentToolCommandSchema = z.object({
  method: z
    .enum(Array.from(COMPLIANT_AGENT_METHODS) as [string, ...string[]])
    .describe('An allowed navigation / read / interaction method.'),
  params: flatCommandParams,
});

export const CompliantAgentToolParamsSchema = compliantParamsObject
  .extend({
    commands: z
      .array(CompliantAgentToolCommandSchema)
      .min(1)
      .describe(COMPLIANT_COMMANDS_DESCRIPTION),
  })
  .strict();

export type CompliantAgentParams = z.infer<typeof CompliantAgentParamsSchema>;

/** A single validated agent command. */
export type AgentCommand = z.infer<typeof AgentCommandSchema>;
/** The full `browserless_agent` tool params (single command, batch, proxy, profile). */
export type AgentParams = z.infer<typeof AgentParamsSchema>;
/** Params for opening a profile-creation session (POST /profile passthrough). */
export type CreateProfileParams = z.infer<typeof CreateProfileSchema>;
