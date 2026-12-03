import { createMcpHttpServer, installShutdownHandlers } from './server.js';

const port = Number(process.env.PORT || 8080);
const { server } = createMcpHttpServer();

installShutdownHandlers(server);

server.listen(port, '0.0.0.0', () => {
  console.log(`MyPlaydex MCP server listening on http://0.0.0.0:${port}/mcp`);
});
