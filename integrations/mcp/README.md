# Any MCP client

The core server is a standard stdio MCP server:

```json
{
  "mcpServers": {
    "dsh-headless": {
      "command": "npx",
      "args": ["-y", "dsh-headless-mcp"]
    }
  }
}
```

No plugin manifest is required for MCP clients. Use this face for clients that
support only raw MCP configuration.
