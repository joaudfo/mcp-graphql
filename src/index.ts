#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { parse } from "graphql/language";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { createServer as createHttpServer, IncomingMessage, ServerResponse } from "node:http";
import { checkDeprecatedArguments } from "./helpers/deprecation.js";
import {
	introspectEndpoint,
	introspectLocalSchema,
	introspectSchemaFromUrl,
} from "./helpers/introspection.js";
import { getVersion } from "./helpers/package.js" with { type: "macro" };

// Check for deprecated command line arguments
checkDeprecatedArguments();

const EnvSchema = z.object({
        NAME: z.string().default("mcp-graphql"),
        ENDPOINT: z.string().url().default("http://localhost:4000/graphql"),
        ALLOW_MUTATIONS: z
                .enum(["true", "false"])
                .transform((value) => value === "true")
                .default("false"),
        HEADERS: z
                .string()
                .default("{}")
                .transform((val) => {
                        try {
                                return JSON.parse(val);
                        } catch (e) {
                                throw new Error("HEADERS must be a valid JSON string");
                        }
                }),
        GRAPHQL_TOKEN: z.string().optional(),
        SCHEMA: z.string().optional(),
        HTTP_PORT: z
                .string()
                .optional()
                .transform((value) => {
                        if (value === undefined) {
                                return undefined;
                        }

                        const trimmed = value.trim();
                        if (trimmed.length === 0) {
                                return 8080;
                        }

                        const parsed = Number.parseInt(trimmed, 10);
                        if (Number.isNaN(parsed)) {
                                throw new Error("HTTP_PORT must be a valid integer");
                        }

                        return parsed;
                }),
});

const env = EnvSchema.parse(process.env);

function isSchemaUrl(schemaPath: string) {
        return schemaPath.startsWith("http://") || schemaPath.startsWith("https://");
}

function formatAuthorizationHeaderValue(token: string | undefined) {
        if (!token) {
                return undefined;
        }

        const trimmed = token.trim();
        if (trimmed.length === 0) {
                return undefined;
        }

        if (/^bearer\s+/i.test(trimmed)) {
                return trimmed;
        }

        return `Bearer ${trimmed}`;
}

function buildGraphqlHeaders(overrideToken?: string) {
        const headers: Record<string, string> = { ...env.HEADERS };
        const authorizationHeader =
                formatAuthorizationHeaderValue(overrideToken) ??
                formatAuthorizationHeaderValue(env.GRAPHQL_TOKEN);

        if (authorizationHeader) {
                if ("Authorization" in headers) {
                        delete headers.Authorization;
                }

                const lowercaseHeaders = headers as Record<string, string> & {
                        authorization?: string;
                };

                if ("authorization" in lowercaseHeaders) {
                        delete lowercaseHeaders.authorization;
                }

                headers.Authorization = authorizationHeader;
        }

        return headers;
}

async function loadConfiguredSchema(headers?: Record<string, string>) {
        if (env.SCHEMA) {
                if (isSchemaUrl(env.SCHEMA)) {
                        return introspectSchemaFromUrl(env.SCHEMA);
                }

                return introspectLocalSchema(env.SCHEMA);
        }

        return introspectEndpoint(env.ENDPOINT, headers ?? env.HEADERS);
}

function createGraphqlServer(options?: { authorizationToken?: string }) {
        const graphqlHeaders = buildGraphqlHeaders(options?.authorizationToken);
        const server = new McpServer({
                name: env.NAME,
                version: getVersion(),
                description: `GraphQL MCP server for ${env.ENDPOINT}`,
        });

        server.resource("graphql-schema", new URL(env.ENDPOINT).href, async (uri) => {
                try {
                        const schema = await loadConfiguredSchema(graphqlHeaders);
                        return {
                                contents: [
                                        {
                                                uri: uri.href,
                                                text: schema,
                                        },
                                ],
                        };
                } catch (error) {
                        throw new Error(`Failed to get GraphQL schema: ${error}`);
                }
        });

        server.tool(
                "introspect-schema",
                "Introspect the GraphQL schema, use this tool before doing a query to get the schema information if you do not have it available as a resource already.",
                {
                        // This is a workaround to help clients that can't handle an empty object as an argument
                        // They will often send undefined instead of an empty object which is not allowed by the schema
                        __ignore__: z
                                .boolean()
                                .default(false)
                                .describe("This does not do anything"),
                },
                async () => {
                        try {
                                const schema = await loadConfiguredSchema(graphqlHeaders);
                                return {
                                        content: [
                                                {
                                                        type: "text",
                                                        text: schema,
                                                },
                                        ],
                                };
                        } catch (error) {
                                return {
                                        isError: true,
                                        content: [
                                                {
                                                        type: "text",
                                                        text: `Failed to introspect schema: ${error}`,
                                                },
                                        ],
                                };
                        }
                },
        );

        server.tool(
                "query-graphql",
                "Query a GraphQL endpoint with the given query and variables",
                {
                        query: z.string(),
                        variables: z.string().optional(),
                },
                async ({ query, variables }) => {
                        try {
                                const parsedQuery = parse(query);

                                // Check if the query is a mutation
                                const isMutation = parsedQuery.definitions.some(
                                        (def) =>
                                                def.kind === "OperationDefinition" && def.operation === "mutation",
                                );

                                if (isMutation && !env.ALLOW_MUTATIONS) {
                                        return {
                                                isError: true,
                                                content: [
                                                        {
                                                                type: "text",
                                                                text: "Mutations are not allowed unless you enable them in the configuration. Please use a query operation instead.",
                                                        },
                                                ],
                                        };
                                }
                        } catch (error) {
                                return {
                                        isError: true,
                                        content: [
                                                {
                                                        type: "text",
                                                        text: `Invalid GraphQL query: ${error}`,
                                                },
                                        ],
                                };
                        }

                        try {
                                const response = await fetch(env.ENDPOINT, {
                                        method: "POST",
                                        headers: {
                                                "Content-Type": "application/json",
                                                ...graphqlHeaders,
                                        },
                                        body: JSON.stringify({
                                                query,
                                                variables,
                                        }),
                                });

                                if (!response.ok) {
                                        const responseText = await response.text();

                                        return {
                                                isError: true,
                                                content: [
                                                        {
                                                                type: "text",
                                                                text: `GraphQL request failed: ${response.statusText}\n${responseText}`,
                                                        },
                                                ],
                                        };
                                }

                                const data = await response.json();

                                if (data.errors && data.errors.length > 0) {
                                        // Contains GraphQL errors
                                        return {
                                                isError: true,
                                                content: [
                                                        {
                                                                type: "text",
                                                                text: `The GraphQL response has errors, please fix the query: ${JSON.stringify(
                                                                        data,
                                                                        null,
                                                                        2,
                                                                )}`,
                                                        },
                                                ],
                                        };
                                }

                                return {
                                        content: [
                                                {
                                                        type: "text",
                                                        text: JSON.stringify(data, null, 2),
                                                },
                                        ],
                                };
                        } catch (error) {
                                throw new Error(`Failed to execute GraphQL query: ${error}`);
                        }
                },
        );

        return server;
}

type SessionEntry = {
        transport: StreamableHTTPServerTransport;
        server: McpServer;
};

function getAuthorizationHeader(req: IncomingMessage) {
        const header = req.headers["authorization"];

        if (Array.isArray(header)) {
                return header[0];
        }

        return header;
}

function getSessionIdHeader(req: IncomingMessage) {
        const header = req.headers["mcp-session-id"];
        if (Array.isArray(header)) {
                return header[0];
        }

        return header;
}

async function parseJsonBody(req: IncomingMessage, res: ServerResponse): Promise<unknown | undefined> {
        const chunks: Buffer[] = [];

        for await (const chunk of req) {
                chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        }

        if (chunks.length === 0) {
                res.writeHead(400).end(
                        JSON.stringify({
                                jsonrpc: "2.0",
                                error: {
                                        code: -32600,
                                        message: "Bad Request: Missing request body",
                                },
                                id: null,
                        }),
                );
                return undefined;
        }

        const bodyString = Buffer.concat(chunks).toString("utf8");

        try {
                return JSON.parse(bodyString);
        } catch (error) {
                res.writeHead(400).end(
                        JSON.stringify({
                                jsonrpc: "2.0",
                                error: {
                                        code: -32700,
                                        message: `Bad Request: Invalid JSON body (${error})`,
                                },
                                id: null,
                        }),
                );
                return undefined;
        }
}

async function main() {
        if (env.HTTP_PORT === undefined) {
                const server = createGraphqlServer();
                const transport = new StdioServerTransport();
                await server.connect(transport);

                console.error(
                        `Started graphql mcp server ${env.NAME} for endpoint: ${env.ENDPOINT}`,
                );
                return;
        }

        const sessionTransports = new Map<string, SessionEntry>();

        const httpServer = createHttpServer(async (req, res) => {
                if (!req.url) {
                        res.writeHead(404).end("Not Found");
                        return;
                }

                const { pathname } = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
                if (pathname !== "/mcp") {
                        res.writeHead(404).end("Not Found");
                        return;
                }

                try {
                        if (req.method === "POST") {
                                const parsedBody = await parseJsonBody(req, res);
                                if (parsedBody === undefined) {
                                        return;
                                }

                                const sessionId = getSessionIdHeader(req);
                                if (sessionId) {
                                        const entry = sessionTransports.get(sessionId);
                                        if (!entry) {
                                                res.writeHead(404).end(
                                                        JSON.stringify({
                                                                jsonrpc: "2.0",
                                                                error: {
                                                                        code: -32001,
                                                                        message: "Session not found",
                                                                },
                                                                id: null,
                                                        }),
                                                );
                                                return;
                                        }

                                        await entry.transport.handleRequest(req, res, parsedBody);
                                        return;
                                }

                                if (!isInitializeRequest(parsedBody)) {
                                        res.writeHead(400).end(
                                                JSON.stringify({
                                                        jsonrpc: "2.0",
                                                        error: {
                                                                code: -32000,
                                                                message: "Bad Request: No valid session ID provided",
                                                        },
                                                        id: null,
                                                }),
                                        );
                                        return;
                                }

                                const authorizationHeader = getAuthorizationHeader(req);
                                const server = createGraphqlServer({
                                        authorizationToken: authorizationHeader,
                                });
                                const transport = new StreamableHTTPServerTransport({
                                        sessionIdGenerator: () => randomUUID(),
                                        onsessioninitialized: (newSessionId) => {
                                                sessionTransports.set(newSessionId, { transport, server });
                                        },
                                });

                                transport.onclose = () => {
                                        const activeSessionId = transport.sessionId;
                                        if (activeSessionId) {
                                                sessionTransports.delete(activeSessionId);
                                        }

                                        void server.close().catch((error) => {
                                                console.error(
                                                        `Failed to close GraphQL MCP server for session ${String(
                                                                activeSessionId,
                                                        )}: ${error}`,
                                                );
                                        });
                                };

                                await server.connect(transport);
                                await transport.handleRequest(req, res, parsedBody);
                                return;
                        }

                        if (req.method === "GET" || req.method === "DELETE") {
                                const sessionId = getSessionIdHeader(req);
                                if (!sessionId) {
                                        res.writeHead(400).end(
                                                JSON.stringify({
                                                        jsonrpc: "2.0",
                                                        error: {
                                                                code: -32000,
                                                                message: "Bad Request: Mcp-Session-Id header is required",
                                                        },
                                                        id: null,
                                                }),
                                        );
                                        return;
                                }

                                const entry = sessionTransports.get(sessionId);
                                if (!entry) {
                                        res.writeHead(404).end(
                                                JSON.stringify({
                                                        jsonrpc: "2.0",
                                                        error: {
                                                                code: -32001,
                                                                message: "Session not found",
                                                        },
                                                        id: null,
                                                }),
                                        );
                                        return;
                                }

                                await entry.transport.handleRequest(req, res);
                                return;
                        }

                        res.writeHead(405).end(
                                JSON.stringify({
                                        jsonrpc: "2.0",
                                        error: {
                                                code: -32000,
                                                message: "Method not allowed.",
                                        },
                                        id: null,
                                }),
                        );
                } catch (error) {
                        console.error(`Error handling HTTP request: ${error}`);
                        if (!res.headersSent) {
                                res.writeHead(500).end(
                                        JSON.stringify({
                                                jsonrpc: "2.0",
                                                error: {
                                                        code: -32603,
                                                        message: "Internal server error",
                                                },
                                                id: null,
                                        }),
                                );
                        }
                }
        });

        await new Promise<void>((resolve) => {
                httpServer.listen(env.HTTP_PORT ?? 8080, resolve);
        });

        console.error(
                `Started graphql mcp server ${env.NAME} for endpoint: ${env.ENDPOINT} on HTTP port ${env.HTTP_PORT ?? 8080}`,
        );
}

main().catch((error) => {
        console.error(`Fatal error in main(): ${error}`);
        process.exit(1);
});
