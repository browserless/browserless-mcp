import { expect } from 'chai';
import sinon from 'sinon';
import { FastMCP } from 'fastmcp';
import { z } from 'zod';
import { registerSurface } from '../../src/tools/register.js';
import type { McpConfig } from '../../src/@types/types.js';

const mockConfig: McpConfig = {
  browserlessToken: 'test-token',
  browserlessApiUrl: 'https://api.example.com',
  nativeFileAllowedHosts: ['files.example'],
  transport: 'httpStream',
  port: 8080,
  requestTimeout: 30000,
  maxRetries: 0,
  cacheTtlMs: 0,
  analyticsEnabled: false,
  complianceMode: false,
  sqsRegion: 'us-east-1',
  oauthEnabled: false,
  oauthRegisterRateLimitPerHour: 300,
  supabaseUrl: '',
  supabaseOAuthClientId: '',
  supabaseOAuthClientSecret: '',
  supabaseServiceRoleKey: '',
  mcpBaseUrl: '',
  oauthAllowedRedirectUriPatterns: [],
};

// MCP clients (notably OpenAI) reject any tool that does not set all three
// behavioural hints to an explicit boolean. fastmcp forwards `annotations`
// verbatim into tools/list, so the hint must live on every tool's annotations.
const REQUIRED_HINTS = [
  'readOnlyHint',
  'destructiveHint',
  'openWorldHint',
] as const;

const DESCRIPTION_LIMIT_BYTES = 2048;

type JsonSchema = {
  description?: string;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema | JsonSchema[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  allOf?: JsonSchema[];
  additionalProperties?: boolean | JsonSchema;
};

const missingDescriptions = (
  schema: JsonSchema | undefined,
  path: string,
): string[] => {
  if (!schema || typeof schema !== 'object') return [];
  const missing: string[] = [];
  if (schema.properties) {
    for (const [name, child] of Object.entries(schema.properties)) {
      const childPath = path ? `${path}.${name}` : name;
      if (!child?.description?.trim()) missing.push(childPath);
      missing.push(...missingDescriptions(child, childPath));
    }
  }
  if (schema.items) {
    const items = Array.isArray(schema.items) ? schema.items : [schema.items];
    items.forEach((item, index) =>
      missing.push(...missingDescriptions(item, `${path}[${index}]`)),
    );
  }
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    schema[key]?.forEach((child, index) =>
      missing.push(...missingDescriptions(child, `${path}.${key}[${index}]`)),
    );
  }
  if (
    schema.additionalProperties &&
    typeof schema.additionalProperties === 'object'
  )
    missing.push(
      ...missingDescriptions(schema.additionalProperties, `${path}.*`),
    );
  return missing;
};

describe('tool annotations', () => {
  afterEach(() => sinon.restore());

  for (const complianceMode of [true, false]) {
    it(`every ${complianceMode ? 'connector' : 'full'} tool sets all three behavioural hints as booleans`, () => {
      const server = new FastMCP({ name: 'test', version: '0.1.0' });
      const addToolSpy = sinon.spy(server, 'addTool');

      registerSurface(server, { ...mockConfig, complianceMode });

      expect(addToolSpy.callCount).to.equal(complianceMode ? 8 : 27);

      addToolSpy.getCalls().forEach((call) => {
        const tool = call.args[0];
        const annotations = tool.annotations ?? {};
        expect(annotations.title, `${tool.name} is missing a title`)
          .to.be.a('string')
          .and.not.equal('');
        expect(
          Buffer.byteLength(tool.description ?? '', 'utf8'),
          `${tool.name} description exceeds ${DESCRIPTION_LIMIT_BYTES} bytes`,
        ).to.be.at.most(DESCRIPTION_LIMIT_BYTES);
        if (tool.parameters instanceof z.ZodType) {
          const schema = z.toJSONSchema(tool.parameters, {
            target: 'draft-7',
            io: 'input',
            unrepresentable: 'any',
          }) as JsonSchema;
          expect(
            missingDescriptions(schema, ''),
            `${tool.name} has undescribed input properties`,
          ).to.deep.equal([]);
        }
        REQUIRED_HINTS.forEach((hint) => {
          expect(
            annotations[hint],
            `${tool.name} is missing ${hint} (must be an explicit boolean)`,
          ).to.be.a('boolean');
        });
        if (complianceMode) {
          expect(
            Object.fromEntries(
              REQUIRED_HINTS.map((hint) => [hint, annotations[hint]]),
            ),
            tool.name,
          ).to.deep.equal(
            ['browserless_pdf', 'browserless_screenshot'].includes(tool.name)
              ? {
                  readOnlyHint: false,
                  destructiveHint: false,
                  openWorldHint: true,
                }
              : {
                  readOnlyHint: true,
                  destructiveHint: false,
                  openWorldHint: tool.name !== 'browserless_performance_result',
                },
          );
        }
      });
    });
  }
});
