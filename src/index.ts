#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as psn from "psn-api";
import { createServer } from "./server.js";

// stdout carries the MCP protocol, so anything for people goes to stderr.
const { server } = createServer(psn);
await server.connect(new StdioServerTransport());
console.error("psn-mcp is running on stdio");
