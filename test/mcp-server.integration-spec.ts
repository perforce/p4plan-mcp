// Copyright (c) 2026, Perforce Software, Inc. All rights reserved.
// Licensed under the MIT License. See LICENSE.txt in the project root.

/**
 * MCP Server Integration Tests (real tools, mocked network)
 *
 * Unlike `mcp-client.e2e-spec.ts` — which registers hand-written mock tools to
 * exercise the SDK protocol layer — this suite boots the *real* NestJS
 * application (real ToolsService, real tool providers, real skill resources)
 * and registers them on a real McpServer via the production
 * `createMcpServer()` factory. It then drives them through a real MCP SDK
 * Client over an in-memory transport.
 *
 * The ONLY thing stubbed is the HTTP/GraphQL boundary (GraphQLClientService),
 * so every layer between the MCP client and the network is the genuine
 * production code path — schema conversion, tool registration, call routing,
 * argument validation, and error surfacing — all validated deterministically
 * with no live P4 Plan server and no AI model.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test, TestingModule } from '@nestjs/testing';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { AppModule } from '../src/app.module';
import { ToolsService } from '../src/tools/tools.service';
import { SkillsTools } from '../src/tools/skills.tools';
import { GraphQLClientService } from '../src/graphql-client/graphql-client.service';
import { createMcpServer } from '../src/factories/mcp-server.factory';
import {
  READ_ONLY_SERVER_INSTRUCTIONS,
  SERVER_INSTRUCTIONS,
} from '../src/config/server-instructions';

// Read independently of the factory so the assertion below proves the
// handshake reports the real package version, not a literal copied twice.
const { version: PACKAGE_VERSION } = JSON.parse(
  readFileSync(join(__dirname, '..', 'package.json'), 'utf8'),
) as { version: string };

jest.setTimeout(20_000);

const AUTH_TOKEN = 'test-token';

interface CallToolResult {
  content: Array<{ type: string; text?: string; data?: string }>;
  isError?: boolean;
}

/** Narrow the SDK's opaque callTool() return value to a typed result. */
function asResult(
  result: Awaited<ReturnType<Client['callTool']>>,
): CallToolResult {
  if ('content' in result) {
    return result as unknown as CallToolResult;
  }
  throw new Error('Unexpected tool result shape — expected content[]');
}

/** Parse the JSON text payload of a tool result. */
function parseText<T>(result: CallToolResult): T {
  return JSON.parse(result.content[0].text ?? 'null') as T;
}

describe('MCP Server integration (real tools, mocked network)', () => {
  let moduleRef: TestingModule;
  let mcpServer: McpServer;
  let client: Client;
  let toolsService: ToolsService;

  // Stub GraphQLClientService — every call the tool handlers make goes here
  // instead of to the network. Individual tests set the resolved value.
  const mockQuery = jest.fn();
  const mockGraphqlClient = {
    query: mockQuery,
    login: jest.fn(),
    getCurrentUser: jest.fn(),
    downloadAttachment: jest.fn(),
    uploadAttachment: jest.fn(),
    healthcheck: jest.fn().mockResolvedValue({ ok: true, status: 200 }),
  };

  // Silence the real winston logger so error-path tests don't spew stack
  // traces to stderr or write timestamped files under .logs/ during tests.
  const silentLogger = {
    log: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    verbose: jest.fn(),
    fatal: jest.fn(),
  };

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(GraphQLClientService)
      .useValue(mockGraphqlClient)
      .overrideProvider('LOGGER')
      .useValue(silentLogger)
      .compile();

    toolsService = moduleRef.get(ToolsService);
    const skillsTools = moduleRef.get(SkillsTools);

    // Build the real server exactly as production does.
    mcpServer = createMcpServer({
      toolsService,
      skillsTools,
      authToken: AUTH_TOKEN,
    });

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'integration-test-client', version: '1.0.0' });

    await mcpServer.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterAll(async () => {
    await client?.close().catch(() => {});
    await mcpServer?.close().catch(() => {});
    await moduleRef?.close().catch(() => {});
  });

  afterEach(() => {
    mockQuery.mockReset();
  });

  // ---------------------------------------------------------------------------
  // Protocol / registration
  // ---------------------------------------------------------------------------

  describe('protocol & registration', () => {
    it('completes the initialize handshake with the real server identity', () => {
      const version = client.getServerVersion();
      expect(version?.name).toBe('p4-plan-mcp');
      expect(version?.version).toBe(PACKAGE_VERSION);
    });

    it('reports tool capabilities after connecting', () => {
      const capabilities = client.getServerCapabilities();
      expect(capabilities).toBeDefined();
      expect(capabilities?.tools).toBeDefined();
    });

    it('exposes every real ToolsService tool over the protocol (no drift)', async () => {
      const { tools } = await client.listTools();
      const publishedNames = tools.map((t) => t.name).sort();
      const registeredNames = toolsService
        .listTools()
        .map((t) => t.name)
        .sort();

      expect(publishedNames).toEqual(registeredNames);
      // Sanity: the real server exposes a substantial tool set.
      expect(publishedNames.length).toBeGreaterThanOrEqual(20);
    });

    it('includes representative tools from every provider', async () => {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);

      expect(names).toEqual(
        expect.arrayContaining([
          'list_projects', // projects
          'get_project',
          'get_current_user', // users
          'list_project_groups', // groups
          'get_my_tasks', // task items
          'create_item', // task crud
          'search_tasks',
          'create_custom_column', // task custom fields
          'update_custom_column',
          'create_project',
        ]),
      );
    });

    it('publishes a valid object input schema for every tool', async () => {
      const { tools } = await client.listTools();
      for (const tool of tools) {
        expect(tool.inputSchema.type).toBe('object');
      }
    });

    it('publishes every parameter description defined on the tools', async () => {
      const { tools } = await client.listTools();
      const definitions = new Map(
        toolsService.listTools().map((tool) => [tool.name, tool]),
      );

      for (const tool of tools) {
        const definition = definitions.get(tool.name);
        const published = (tool.inputSchema.properties ?? {}) as Record<
          string,
          { description?: string }
        >;
        for (const [key, property] of Object.entries(
          definition?.inputSchema.properties ?? {},
        )) {
          const { description } = property as { description?: string };
          if (description) {
            expect({
              tool: tool.name,
              key,
              description: published[key]?.description,
            }).toEqual({ tool: tool.name, key, description });
          }
        }
      }
    });

    it('keeps enum values in the published schema', async () => {
      const { tools } = await client.listTools();
      const createColumn = tools.find((t) => t.name === 'create_custom_column');
      const columnType = (
        createColumn?.inputSchema.properties as Record<
          string,
          { enum?: string[] }
        >
      ).columnType;

      expect(columnType.enum).toContain('timeSpent');
    });

    it('marks required arguments as required in the published schema', async () => {
      const { tools } = await client.listTools();
      const getProject = tools.find((t) => t.name === 'get_project');

      expect(getProject).toBeDefined();
      expect(getProject?.inputSchema.required).toEqual(
        expect.arrayContaining(['projectId']),
      );
    });
  });

  // ---------------------------------------------------------------------------
  // Tool calls routed through the real handler chain
  // ---------------------------------------------------------------------------

  describe('tools/call routing', () => {
    it('routes list_projects through the real handler to the graphql layer', async () => {
      const projects = [
        { id: 'p-1', name: 'Project Alpha' },
        { id: 'p-2', name: 'Project Beta' },
      ];
      mockQuery.mockResolvedValueOnce({ userProjects: projects });

      const result = asResult(
        await client.callTool({ name: 'list_projects', arguments: {} }),
      );

      expect(result.isError).toBeFalsy();
      expect(parseText(result)).toEqual(projects);

      // The real auth token was threaded all the way through.
      expect(mockQuery).toHaveBeenCalledTimes(1);
      const [, variables, token] = mockQuery.mock.calls[0] as [
        string,
        Record<string, unknown>,
        string,
      ];
      expect(variables).toEqual({});
      expect(token).toBe(AUTH_TOKEN);
    });

    it('forwards arguments through to the graphql variables', async () => {
      mockQuery.mockResolvedValueOnce({
        project: { id: 'p-1', name: 'Project Alpha' },
      });

      const result = asResult(
        await client.callTool({
          name: 'get_project',
          arguments: { projectId: 'p-1' },
        }),
      );

      expect(result.isError).toBeFalsy();
      expect(parseText<{ id: string }>(result).id).toBe('p-1');

      const [, variables, token] = mockQuery.mock.calls[0] as [
        string,
        Record<string, unknown>,
        string,
      ];
      expect(variables).toEqual({ id: 'p-1' });
      expect(token).toBe(AUTH_TOKEN);
    });

    it('surfaces missing-required-argument validation as an error result', async () => {
      const result = asResult(
        await client.callTool({ name: 'get_project', arguments: {} }),
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('projectId');
      // Validation short-circuits before any network call.
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('surfaces a thrown graphql error as an error result, not a crash', async () => {
      mockQuery.mockRejectedValueOnce(
        new Error('GraphQL Error: something broke'),
      );

      const result = asResult(
        await client.callTool({
          name: 'get_project',
          arguments: { projectId: 'p-1' },
        }),
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('something broke');
    });

    it('coerces loosely typed arguments the way smaller models send them', async () => {
      mockQuery.mockResolvedValueOnce({ columns: [] }).mockResolvedValueOnce({
        createTimeSpentCustomColumn: { id: 'col-1', name: 'Time Spent' },
      });

      const result = asResult(
        await client.callTool({
          name: 'create_custom_column',
          arguments: {
            projectId: 100,
            name: 'Time Spent',
            columnType: 'Time Spent',
            useForTimeReporting: 'true',
            updateWorkRemaining: 'no',
          },
        }),
      );

      expect(result.isError).toBeFalsy();
      const [query, variables] = mockQuery.mock.calls[1] as [
        string,
        Record<string, unknown>,
      ];
      expect(query).toContain('createTimeSpentCustomColumn(');
      expect(variables).toEqual({
        projectID: '100',
        input: {
          name: 'Time Spent',
          readOnly: false,
          activated: true,
          useForTimeReporting: true,
          updateWorkRemaining: false,
        },
      });
    });

    it('accepts a type alias and keeps commas inside drop-list labels', async () => {
      mockQuery.mockResolvedValueOnce({ columns: [] }).mockResolvedValueOnce({
        createSingleSelectionDropListCustomColumn: { id: 'col-1' },
      });

      const result = asResult(
        await client.callTool({
          name: 'create_custom_column',
          arguments: {
            projectId: '100',
            name: 'Area',
            columnType: 'dropdown',
            dropListItems: ['Q1, 2026', 'Backend'],
          },
        }),
      );

      expect(result.isError).toBeFalsy();
      const [, variables] = mockQuery.mock.calls[1] as [
        string,
        { input: Record<string, unknown> },
      ];
      expect(variables.input.dropListItems).toEqual([
        { name: 'Q1, 2026', icon: 'default' },
        { name: 'Backend', icon: 'default' },
      ]);
    });

    it.each([
      ['Time Spent', 'createTimeSpentCustomColumn('],
      ['TimeSpentCustomColumn', 'createTimeSpentCustomColumn('],
      ['integer', 'createNumberCustomColumn('],
      ['url', 'createHyperlinkCustomColumn('],
      ['date and time', 'createDateTimeCustomColumn('],
    ])('maps the column type %p', async (columnType, expectedMutation) => {
      mockQuery
        .mockResolvedValueOnce({ columns: [] })
        .mockResolvedValueOnce({ created: { id: 'col-1' } });

      const result = asResult(
        await client.callTool({
          name: 'create_custom_column',
          arguments: { projectId: '100', name: 'New column', columnType },
        }),
      );

      expect(result.isError).toBeFalsy();
      const [query] = mockQuery.mock.calls[1] as [string];
      expect(query).toContain(expectedMutation);
    });

    const riskColumn = {
      columns: [
        {
          id: '30',
          projectID: '100',
          name: 'Risk',
          readOnly: false,
          __typename: 'SingleSelectionDropListCustomColumn',
          activated: true,
          items: [
            { id: '1', name: 'Yes' },
            { id: '2', name: 'Yes, with caveats' },
          ],
        },
      ],
    };

    it('shows the guided error for an option change without an option', async () => {
      mockQuery.mockResolvedValueOnce(riskColumn);

      const result = asResult(
        await client.callTool({
          name: 'update_custom_column',
          arguments: {
            projectId: '100',
            columnId: 'Risk',
            updateDropListItems: [{ name: 'Severe' }],
          },
        }),
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(
        "updateDropListItems[0] needs 'option' (the option ID or current name)",
      );
    });

    it('keeps commas in an option label sent as one string', async () => {
      mockQuery
        .mockResolvedValueOnce(riskColumn)
        .mockResolvedValueOnce({ updateCustomColumn: { id: '31' } });

      const result = asResult(
        await client.callTool({
          name: 'update_custom_column',
          arguments: {
            projectId: '100',
            columnId: 'Risk',
            removeDropListItems: 'Yes, with caveats',
          },
        }),
      );

      expect(result.isError).toBeFalsy();
      const [, variables] = mockQuery.mock.calls[1] as [
        string,
        { input: Record<string, unknown> },
      ];
      expect(variables.input).toEqual({ removeDropListItemIDs: ['2'] });
    });

    it('rejects NoRelease mixed with a release ID sent as one string', async () => {
      mockQuery.mockResolvedValueOnce({
        item: { __typename: 'ScheduledTask' },
      });

      const result = asResult(
        await client.callTool({
          name: 'update_item',
          arguments: { itemId: '54230', releaseIDs: 'NoRelease, 54226' },
        }),
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(
        '"NoRelease" must be the only entry in releaseIDs',
      );
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    it('assigns groups given by name as one comma-separated string', async () => {
      mockQuery
        .mockResolvedValueOnce({ item: { __typename: 'BacklogTask' } })
        .mockResolvedValueOnce({ item: { id: '54230', projectID: '1100' } })
        .mockResolvedValueOnce({
          projectAvailableUsersAndGroups: [
            { __typename: 'NormalUser', id: '13', name: 'UserA' },
            null,
            { __typename: 'UserGroup', id: '501', name: 'Audio team' },
            { __typename: 'UserGroup', id: '502', name: 'QA' },
          ],
        })
        .mockResolvedValueOnce({
          updateBacklogTask: {
            id: '54230',
            assignedTo: [],
            assignedGroups: [],
          },
        });

      const result = asResult(
        await client.callTool({
          name: 'update_item',
          arguments: { itemId: '54230', assignedGroups: 'audio team, 502' },
        }),
      );

      expect(result.isError).toBeFalsy();
      const [, variables] = mockQuery.mock.calls[3] as [
        string,
        { input: Record<string, unknown> },
      ];
      expect(variables.input).toEqual({
        id: '54230',
        assignedGroups: ['501', '502'],
      });
    });

    it('rejects drop-list options sent as one comma-separated string', async () => {
      const result = asResult(
        await client.callTool({
          name: 'create_custom_column',
          arguments: {
            projectId: '100',
            name: 'Area',
            columnType: 'dropdown',
            dropListItems: 'Bug, regression',
          },
        }),
      );

      expect(result.isError).toBe(true);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it.each(['time', 'list'])(
      'does not guess a column type for %p',
      async (columnType) => {
        const result = asResult(
          await client.callTool({
            name: 'create_custom_column',
            arguments: { projectId: '100', name: 'Vague', columnType },
          }),
        );

        expect(result.isError).toBe(true);
        expect(mockQuery).not.toHaveBeenCalled();
      },
    );

    it('rejects a JSON-string option with unknown keys instead of using it as a label', async () => {
      const result = asResult(
        await client.callTool({
          name: 'create_custom_column',
          arguments: {
            projectId: '100',
            name: 'Area',
            columnType: 'dropdown',
            dropListItems: ['{"label":"Low","color":"red"}'],
          },
        }),
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('not a valid option');
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('rejects malformed JSON lists instead of splitting them', async () => {
      const result = asResult(
        await client.callTool({
          name: 'create_custom_column',
          arguments: {
            projectId: '100',
            name: 'Area',
            columnType: 'dropdown',
            dropListItems: "['Low','High']",
          },
        }),
      );

      expect(result.isError).toBe(true);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('creates a project from loosely typed arguments', async () => {
      mockGraphqlClient.getCurrentUser.mockResolvedValueOnce({
        id: '1',
        name: 'Admin',
      });
      mockQuery.mockImplementation((query: string) => {
        if (query.includes('GetUsersAndGroups')) {
          return Promise.resolve({
            users: [
              {
                __typename: 'NormalUser',
                id: '13',
                name: 'UserA',
                isDeleted: false,
                isLocked: false,
              },
              {
                __typename: 'NormalUser',
                id: '14',
                name: 'UserB',
                isDeleted: false,
                isLocked: false,
              },
            ],
            userGroups: [],
          });
        }
        if (query.includes('CreateProject')) {
          return Promise.resolve({
            createProject: { id: '500', name: 'Apollo' },
          });
        }
        return Promise.resolve({});
      });

      const result = asResult(
        await client.callTool({
          name: 'create_project',
          arguments: {
            name: 'Apollo',
            defaultMode: 'Gantt',
            methodTemplate: 'LEAN',
            members: '13, 14',
            addMeAsManager: 'no',
          },
        }),
      );

      expect(result.isError).toBeFalsy();
      const createCall = (
        mockQuery.mock.calls as Array<[string, Record<string, unknown>]>
      ).find(([query]) => query.includes('CreateProject'));
      expect(createCall?.[1]).toEqual({
        input: {
          name: 'Apollo',
          defaultMode: 'taskScheduling',
          methodTemplate: 'lean',
        },
      });
      expect(
        parseText<{ members: string[]; managers: string[] }>(result),
      ).toMatchObject({ members: ['UserA', 'UserB'], managers: [] });
    });

    it('still rejects values that cannot be mapped unambiguously', async () => {
      const result = asResult(
        await client.callTool({
          name: 'create_custom_column',
          arguments: { projectId: '100', name: 'Calc', columnType: 'formula' },
        }),
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('timeSpent');
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('supports interleaved list and call operations over one session', async () => {
      mockQuery.mockResolvedValue({ userProjects: [] });

      const { tools: before } = await client.listTools();
      expect(before.length).toBeGreaterThan(0);

      const result = asResult(
        await client.callTool({ name: 'list_projects', arguments: {} }),
      );
      expect(result.isError).toBeFalsy();

      // The tool set is stable across calls on the same connection.
      const { tools: after } = await client.listTools();
      expect(after.map((t) => t.name)).toEqual(before.map((t) => t.name));
    });
  });

  // ---------------------------------------------------------------------------
  // Tool annotations & read-only mode
  // ---------------------------------------------------------------------------

  describe('tool annotations', () => {
    it('publishes annotations for every tool', async () => {
      const { tools } = await client.listTools();

      tools.forEach((tool) => {
        expect(typeof tool.annotations?.readOnlyHint).toBe('boolean');
      });
      const createItem = tools.find((t) => t.name === 'create_item');
      expect(createItem?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
      });
    });
  });

  describe('upload_attachment and client roots', () => {
    let rootsServer: McpServer;
    let rootsClient: Client;
    let workspace: string;
    let elsewhere: string;

    beforeAll(async () => {
      workspace = mkdtempSync(join(tmpdir(), 'p4plan-it-root-'));
      elsewhere = mkdtempSync(join(tmpdir(), 'p4plan-it-other-'));
      writeFileSync(join(workspace, 'shot.png'), 'PNG');
      writeFileSync(join(elsewhere, 'secret.txt'), 'nope');

      rootsServer = createMcpServer({
        toolsService,
        skillsTools: moduleRef.get(SkillsTools),
        authToken: AUTH_TOKEN,
      });
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      rootsClient = new Client(
        { name: 'integration-test-roots-client', version: '1.0.0' },
        { capabilities: { roots: {} } },
      );
      rootsClient.setRequestHandler(ListRootsRequestSchema, () => ({
        roots: [{ uri: pathToFileURL(workspace).href, name: 'workspace' }],
      }));
      await rootsServer.connect(serverTransport);
      await rootsClient.connect(clientTransport);
    });

    afterAll(async () => {
      await rootsClient?.close().catch(() => {});
      await rootsServer?.close().catch(() => {});
      rmSync(workspace, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    });

    beforeEach(() => {
      mockGraphqlClient.uploadAttachment.mockReset();
      mockGraphqlClient.uploadAttachment.mockResolvedValue({
        p4PlanPath: 'hansoft://server/DocumentID/1',
      });
    });

    it('is a write tool that only adds data', async () => {
      const { tools } = await client.listTools();
      const upload = tools.find((t) => t.name === 'upload_attachment');

      expect(upload?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      });
    });

    it('uploads a file inside a root the client shares', async () => {
      mockQuery
        .mockResolvedValueOnce({ item: { attachments: [] } })
        .mockResolvedValueOnce({
          item: {
            attachments: [{ path: 'Att/shot.png', size: 3, coverImage: true }],
          },
        });

      const result = asResult(
        await rootsClient.callTool({
          name: 'upload_attachment',
          arguments: { taskId: '42', filePath: join(workspace, 'shot.png') },
        }),
      );

      expect(result.isError).toBeFalsy();
      expect(parseText<{ path: string }>(result).path).toBe('Att/shot.png');
      expect(mockGraphqlClient.uploadAttachment).toHaveBeenCalledTimes(1);
    });

    it('refuses a file outside the roots without uploading', async () => {
      mockQuery.mockResolvedValue({ item: { attachments: [] } });

      const result = asResult(
        await rootsClient.callTool({
          name: 'upload_attachment',
          arguments: { taskId: '42', filePath: join(elsewhere, 'secret.txt') },
        }),
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('outside the folders');
      expect(mockGraphqlClient.uploadAttachment).not.toHaveBeenCalled();
    });

    it('refuses local files when the client shares no roots', async () => {
      mockQuery.mockResolvedValue({ item: { attachments: [] } });

      const result = asResult(
        await client.callTool({
          name: 'upload_attachment',
          arguments: { taskId: '42', filePath: join(workspace, 'shot.png') },
        }),
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('P4PLAN_UPLOAD_DIRS');
      expect(mockGraphqlClient.uploadAttachment).not.toHaveBeenCalled();
    });
  });

  describe('read-only mode', () => {
    let readOnlyServer: McpServer;
    let readOnlyClient: Client;

    beforeAll(async () => {
      readOnlyServer = createMcpServer({
        toolsService,
        skillsTools: moduleRef.get(SkillsTools),
        authToken: AUTH_TOKEN,
        instructions: READ_ONLY_SERVER_INSTRUCTIONS,
        readOnly: true,
      });
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      readOnlyClient = new Client({
        name: 'integration-test-readonly-client',
        version: '1.0.0',
      });
      await readOnlyServer.connect(serverTransport);
      await readOnlyClient.connect(clientTransport);
    });

    afterAll(async () => {
      await readOnlyClient?.close().catch(() => {});
      await readOnlyServer?.close().catch(() => {});
    });

    it('publishes only read tools', async () => {
      const { tools } = await readOnlyClient.listTools();
      const names = tools.map((t) => t.name).sort();

      expect(names).toEqual(
        toolsService
          .listTools({ readOnly: true })
          .map((t) => t.name)
          .sort(),
      );
      expect(names).toContain('get_tasks');
      expect(names).not.toContain('post_comment');
      expect(names).not.toContain('delete_comment');
      expect(names).not.toContain('upload_attachment');
      tools.forEach((tool) => {
        expect(tool.annotations?.readOnlyHint).toBe(true);
      });
    });

    it('rejects a call to a write tool without reaching the API', async () => {
      const result = asResult(
        await readOnlyClient.callTool({
          name: 'post_comment',
          arguments: { taskId: '1', text: 'hello' },
        }),
      );

      // Write tools are not registered, so the SDK answers before any handler.
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Tool post_comment not found');
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('still serves read tools', async () => {
      mockQuery.mockResolvedValue({
        userProjects: [{ id: '1', name: 'Alpha' }],
      });

      const result = asResult(
        await readOnlyClient.callTool({ name: 'list_projects', arguments: {} }),
      );

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('Alpha');
    });

    it('tells the model that writes are unavailable', () => {
      const instructions = readOnlyClient.getInstructions() ?? '';

      expect(instructions).toContain('READ-ONLY MODE');
      // The rules for writing comments and fields only make sense with write tools.
      expect(instructions).not.toContain('post_comment');
      expect(instructions).not.toContain('comment-html-format');
      expect(SERVER_INSTRUCTIONS).toContain('post_comment');
    });
  });

  // ---------------------------------------------------------------------------
  // Skill resources
  // ---------------------------------------------------------------------------

  describe('skill resources', () => {
    it('registers skill documents as readable MCP resources', async () => {
      const { resources } = await client.listResources();
      expect(resources.length).toBeGreaterThan(0);

      const first = resources[0];
      expect(first.uri).toMatch(/^skill:\/\/p4-plan\//);

      const read = await client.readResource({ uri: first.uri });
      expect(read.contents.length).toBeGreaterThan(0);
      const [content] = read.contents;
      expect('text' in content && typeof content.text).toBe('string');
    });
  });
});
