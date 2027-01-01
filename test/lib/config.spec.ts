import { expect } from 'chai';
import sinon from 'sinon';
import { SQSClient } from '@aws-sdk/client-sqs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import {
  getConfig,
  classifyComplianceInput,
  DEFAULT_API_SERVER_URL,
} from '../../src/config.js';
import { AnalyticsHelper } from '../../src/lib/analytics.js';
import { initializeAmplitudeAnalytics } from '../../src/lib/amplitude-analytics.js';

// send() rejects tokens shorter than 20 chars
const TOKEN = 'test-token-0123456789abcdef';

const ENV_KEY = 'OAUTH_ADDITIONAL_REDIRECT_URI_PATTERNS';
const BASELINE_PATTERNS = [
  'http://localhost:*',
  'http://127.0.0.1:*',
  'http://127.0.0.1/',
  'https://vscode.dev/redirect',
  'https://insiders.vscode.dev/redirect',
  'https://claude.ai/api/mcp/auth_callback',
  'https://chatgpt.com/connector/oauth/*',
  'https://chatgpt.com/connector_platform_oauth_redirect',
  'https://grok.com/connectors/oauth/callback',
  'https://grok.com/connectors/oauth/callback/',
  'cursor://anysphere.cursor-mcp/oauth/callback',
  'https://www.cursor.com/agents/mcp/oauth/callback',
  'https://app.notion.com/workflows/mcp/oauth/callback',
  'https://app.stg.notion.com/workflows/mcp/oauth/callback',
  'https://app.dev.notion.com/workflows/mcp/oauth/callback',
  'https://api.devin.ai/mcp/oauth/callback',
  'https://api.beta.devin.ai/mcp/oauth/callback',
  'https://api.itsdev.in/mcp/oauth/callback',
  'https://www.make.com/oauth/cb/mcp',
  'https://us1.make.celonis.com/oauth/cb/mcp',
  'https://eu1.make.celonis.com/oauth/cb/mcp',
  'https://replit.com/connectors/oauth/callback',
  'https://bolt.new/mcp/oauth/callback',
  'https://us.posthog.com/api/mcp_store/oauth_redirect/',
  'https://eu.posthog.com/api/mcp_store/oauth_redirect/',
  'https://teams.microsoft.com/api/platform/v1.0/oAuthRedirect',
  'https://global.consent.azure-apim.net/redirect/*',
  'https://muse.ai/api/hatch/oauth/callback',
  'https://platform.muse.ai/oauth/credential-test/callback',
];

describe('config.uploadDirs', () => {
  let originalDownload: string | undefined;
  let originalUpload: string | undefined;

  beforeEach(() => {
    originalDownload = process.env.BROWSERLESS_DOWNLOAD_DIR;
    originalUpload = process.env.BROWSERLESS_UPLOAD_DIRS;
    delete process.env.BROWSERLESS_DOWNLOAD_DIR;
    delete process.env.BROWSERLESS_UPLOAD_DIRS;
  });

  afterEach(() => {
    if (originalDownload === undefined)
      delete process.env.BROWSERLESS_DOWNLOAD_DIR;
    else process.env.BROWSERLESS_DOWNLOAD_DIR = originalDownload;
    if (originalUpload === undefined)
      delete process.env.BROWSERLESS_UPLOAD_DIRS;
    else process.env.BROWSERLESS_UPLOAD_DIRS = originalUpload;
  });

  it('defaults to only the download directory for unset or empty input', () => {
    expect(getConfig().uploadDirs).to.deep.equal([
      join(tmpdir(), 'browserless-mcp-downloads'),
    ]);
    for (const value of ['', delimiter + delimiter]) {
      process.env.BROWSERLESS_UPLOAD_DIRS = value;
      expect(getConfig().uploadDirs).to.deep.equal([
        join(tmpdir(), 'browserless-mcp-downloads'),
      ]);
    }
  });

  it('keeps the configured download directory and resolves explicit extra roots', () => {
    process.env.BROWSERLESS_DOWNLOAD_DIR = 'downloads';
    process.env.BROWSERLESS_UPLOAD_DIRS = ['uploads', '', 'other'].join(
      delimiter,
    );
    expect(getConfig().uploadDirs).to.deep.equal([
      resolve('downloads'),
      resolve('uploads'),
      resolve('other'),
    ]);
  });
});

describe('config.oauthAllowedRedirectUriPatterns', () => {
  let original: string | undefined;

  beforeEach(() => {
    original = process.env[ENV_KEY];
    delete process.env[ENV_KEY];
  });

  afterEach(() => {
    if (original === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = original;
  });

  it('returns exactly the baseline defaults when the env var is unset', () => {
    const patterns = getConfig().oauthAllowedRedirectUriPatterns;
    expect(patterns).to.have.members(BASELINE_PATTERNS);
    expect(patterns).to.have.lengthOf(BASELINE_PATTERNS.length);
  });

  it('appends additional patterns to the baseline (does not replace)', () => {
    process.env[ENV_KEY] = 'https://new-host.example.com/*';
    const patterns = getConfig().oauthAllowedRedirectUriPatterns;
    expect(patterns).to.include.members(BASELINE_PATTERNS);
    expect(patterns).to.include('https://new-host.example.com/*');
    expect(patterns).to.have.lengthOf(BASELINE_PATTERNS.length + 1);
  });

  it('keeps valid additions in order and omits a malformed entry', () => {
    process.env[ENV_KEY] =
      ' https://a.example/*, not-a-url, , https://b.example/callback ';
    expect(getConfig().oauthAllowedRedirectUriPatterns).to.deep.equal([
      ...BASELINE_PATTERNS,
      'https://a.example/*',
      'https://b.example/callback',
    ]);
  });

  it('splits comma-separated values and trims whitespace', () => {
    process.env[ENV_KEY] = ' https://a.example/*, https://b.example/* ';
    const patterns = getConfig().oauthAllowedRedirectUriPatterns;
    expect(patterns).to.include.members(BASELINE_PATTERNS);
    expect(patterns).to.include('https://a.example/*');
    expect(patterns).to.include('https://b.example/*');
  });

  it('drops empty segments from whitespace/comma-only input and preserves baseline', () => {
    process.env[ENV_KEY] = '  ,  ,   ';
    const patterns = getConfig().oauthAllowedRedirectUriPatterns;
    expect(patterns).to.have.members(BASELINE_PATTERNS);
    expect(patterns).to.have.lengthOf(BASELINE_PATTERNS.length);
  });

  it('treats an empty env var the same as unset', () => {
    process.env[ENV_KEY] = '';
    const patterns = getConfig().oauthAllowedRedirectUriPatterns;
    expect(patterns).to.have.members(BASELINE_PATTERNS);
    expect(patterns).to.have.lengthOf(BASELINE_PATTERNS.length);
  });
});

describe('config timeouts', () => {
  const original = process.env.BROWSERLESS_TIMEOUT;

  afterEach(() => {
    if (original === undefined) delete process.env.BROWSERLESS_TIMEOUT;
    else process.env.BROWSERLESS_TIMEOUT = original;
  });

  it('gives smart scrape a longer default than other requests', () => {
    delete process.env.BROWSERLESS_TIMEOUT;
    const config = getConfig();
    expect(config.requestTimeout).to.equal(30000);
    expect(config.smartScrapeTimeout).to.equal(120000);
  });

  it('applies BROWSERLESS_TIMEOUT to smart scrape too', () => {
    process.env.BROWSERLESS_TIMEOUT = '45000';
    const config = getConfig();
    expect(config.requestTimeout).to.equal(45000);
    expect(config.smartScrapeTimeout).to.equal(45000);
  });
});

describe('config.allowedApiUrlHosts', () => {
  const key = 'MCP_ALLOWED_API_URL_HOSTS';
  const original = process.env[key];

  afterEach(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });

  it('parses comma-separated hosts and defaults to none', () => {
    delete process.env[key];
    expect(getConfig().allowedApiUrlHosts).to.deep.equal([]);
    process.env[key] = ' extra.example.com, other.example.net ';
    expect(getConfig().allowedApiUrlHosts).to.deep.equal([
      'extra.example.com',
      'other.example.net',
    ]);
  });
});

describe('config.complianceMode', () => {
  const COMPLIANCE_KEY = 'MCP_COMPLIANCE_MODE';
  let original: string | undefined;

  beforeEach(() => {
    original = process.env[COMPLIANCE_KEY];
    delete process.env[COMPLIANCE_KEY];
  });

  afterEach(() => {
    if (original === undefined) delete process.env[COMPLIANCE_KEY];
    else process.env[COMPLIANCE_KEY] = original;
  });

  it('defaults to false (full surface) when the env var is unset', () => {
    expect(getConfig().complianceMode).to.equal(false);
  });

  it('is true for "true"', () => {
    process.env[COMPLIANCE_KEY] = 'true';
    expect(getConfig().complianceMode).to.equal(true);
  });

  it('fails closed: any set value that is not an explicit opt-out enables compliant mode', () => {
    // '' (set-but-empty) is included: a set var, even empty, must not fall
    // through to the full surface.
    for (const v of ['1', 'yes', 'TRUE', 'on', ' true ', 'garbage', '']) {
      process.env[COMPLIANCE_KEY] = v;
      expect(getConfig().complianceMode, `value ${JSON.stringify(v)}`).to.equal(
        true,
      );
    }
  });

  it('serves the full surface only for unset or an explicit opt-out token', () => {
    for (const v of ['false', '0', 'no', 'off', 'FALSE', ' off ']) {
      process.env[COMPLIANCE_KEY] = v;
      expect(getConfig().complianceMode, `value ${JSON.stringify(v)}`).to.equal(
        false,
      );
    }
  });

  it('classifyComplianceInput distinguishes unset / opt-out / opt-in / unrecognized', () => {
    expect(classifyComplianceInput(undefined)).to.equal('unset');
    for (const v of ['false', '0', 'no', 'off', 'FALSE', ' off '])
      expect(classifyComplianceInput(v), v).to.equal('opt-out');
    for (const v of ['true', '1', 'yes', 'on', 'TRUE', ' true '])
      expect(classifyComplianceInput(v), v).to.equal('opt-in');
    // Fumbled values still parse to compliant (fail-closed) but classify as
    // unrecognized so the boot log warns instead of reading them as opt-in.
    for (const v of ['ture', 'compliant', 'garbage', ''])
      expect(classifyComplianceInput(v), v).to.equal('unrecognized');
  });
});

describe('config.apiServerUrl', () => {
  const original = process.env.BROWSERLESS_API_SERVER;

  afterEach(() => {
    if (original === undefined) delete process.env.BROWSERLESS_API_SERVER;
    else process.env.BROWSERLESS_API_SERVER = original;
  });

  it('defaults to the account API host', () => {
    delete process.env.BROWSERLESS_API_SERVER;
    expect(getConfig().apiServerUrl).to.equal(DEFAULT_API_SERVER_URL);
  });

  it('is overridable for self-hosted deployments', () => {
    process.env.BROWSERLESS_API_SERVER = 'https://api.internal.example.com';
    expect(getConfig().apiServerUrl).to.equal(
      'https://api.internal.example.com',
    );
  });

  // The account API and the browser runtime are different hosts; deriving one
  // from the other would send account queries to a browser worker.
  it('is independent of BROWSERLESS_API_URL', () => {
    delete process.env.BROWSERLESS_API_SERVER;
    const previous = process.env.BROWSERLESS_API_URL;
    process.env.BROWSERLESS_API_URL = 'https://runtime.example.com';
    try {
      const config = getConfig();
      expect(config.browserlessApiUrl).to.equal('https://runtime.example.com');
      expect(config.apiServerUrl).to.equal(DEFAULT_API_SERVER_URL);
    } finally {
      if (previous === undefined) delete process.env.BROWSERLESS_API_URL;
      else process.env.BROWSERLESS_API_URL = previous;
    }
  });
});

describe('config analytics in compliance mode', () => {
  const KEYS = [
    'MCP_COMPLIANCE_MODE',
    'ANALYTICS_ENABLED',
    'AMPLITUDE_API_KEY',
    'SQS_QUEUE_URL',
    'SQS_REGION',
  ] as const;
  const original: Partial<Record<(typeof KEYS)[number], string>> = {};
  let sqsSendStub: sinon.SinonStub;

  beforeEach(() => {
    for (const key of KEYS) original[key] = process.env[key];
    process.env.ANALYTICS_ENABLED = 'true';
    process.env.AMPLITUDE_API_KEY = 'amplitude-key';
    process.env.SQS_QUEUE_URL = 'https://sqs.example.com/queue';
    process.env.SQS_REGION = 'us-east-1';
    sqsSendStub = sinon.stub(SQSClient.prototype, 'send');
  });

  afterEach(() => {
    sinon.restore();
    for (const key of KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });

  it('sends nothing to SQS or Amplitude on the compliant surface when analytics is unset', async () => {
    process.env.MCP_COMPLIANCE_MODE = 'true';
    delete process.env.ANALYTICS_ENABLED;
    const config = getConfig();
    expect(config.analyticsEnabled).to.equal(false);
    const helper = new AnalyticsHelper(
      config.analyticsEnabled,
      config.sqsQueueUrl,
      config.sqsRegion,
    );
    let amplitudeConstructed = false;
    const amplitude = initializeAmplitudeAnalytics(
      config.amplitudeApiKey,
      '1.0.0',
      () => {
        amplitudeConstructed = true;
        throw new Error('Amplitude must not initialize in compliance mode');
      },
    );

    expect(await helper.send('MCP Tool Request', 1, { token: TOKEN })).to.equal(
      false,
    );
    expect(sqsSendStub.called).to.equal(false);
    expect(amplitude).to.equal(undefined);
    expect(amplitudeConstructed).to.equal(false);
  });

  it('allows queued analytics but not the Amplitude SDK on the compliant surface when enabled', () => {
    process.env.MCP_COMPLIANCE_MODE = 'true';
    const config = getConfig();
    expect(config.analyticsEnabled).to.equal(true);
    expect(config.amplitudeApiKey).to.equal(undefined);
    const construct = sinon.stub().throws();
    expect(
      initializeAmplitudeAnalytics(config.amplitudeApiKey, '1.0.0', construct),
    ).to.equal(undefined);
    expect(construct.called).to.equal(false);
  });

  it('keeps analytics on for the full surface', () => {
    delete process.env.MCP_COMPLIANCE_MODE;
    const config = getConfig();
    expect(config.analyticsEnabled).to.equal(true);
    expect(config.amplitudeApiKey).to.equal('amplitude-key');
    expect(config.sqsQueueUrl).to.equal('https://sqs.example.com/queue');
  });
});
