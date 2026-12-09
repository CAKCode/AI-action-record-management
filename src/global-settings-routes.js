const { configurationError } = require('./global-environment');
const { createGlobalMcpConfiguration } = require('./global-mcp');
const { createConnectorRuntime } = require('./connector-runtime');

function createGlobalSettingsRoutes(options) {
  const environmentStore = options.environmentStore;
  const environmentValues = () => environmentStore.values();
  const mcp = options.mcp || createGlobalMcpConfiguration({
    environmentValues, beforeSave: () => options.assertWritable(options.database()),
  });
  const runtime = options.runtime || createConnectorRuntime({ environmentValues });
  return async function globalSettingsRoutes(req, res, pathname, context) {
    if (!pathname.startsWith('/api/global-settings/')) return false;
    if (pathname === '/api/global-settings/environment') {
      if (req.method === 'GET') options.json(res, environmentStore.list());
      else if (req.method === 'POST') options.json(res, environmentStore.create(await options.readBody(req), context), 201);
      else options.json(res, { error: 'Method not allowed' }, 405);
      return true;
    }
    const variable = /^\/api\/global-settings\/environment\/([^/]+)$/.exec(pathname);
    if (variable) {
      let name;
      try { name = decodeURIComponent(variable[1]); } catch { throw configurationError('Invalid environment variable name'); }
      if (req.method === 'PUT') options.json(res, environmentStore.update(name, await options.readBody(req), context));
      else if (req.method === 'DELETE') options.json(res, environmentStore.remove(name, await options.readBody(req), context));
      else options.json(res, { error: 'Method not allowed' }, 405);
      return true;
    }
    if (pathname === '/api/global-settings/mcp') {
      if (req.method === 'GET') options.json(res, await mcp.list());
      else if (req.method === 'POST') {
        const body = await options.readBody(req);
        options.assertWritable(options.database());
        const result = await mcp.save(body);
        options.audit({ scope: 'configuration', entityType: 'global_mcp', entityId: body.name, kind: 'global_mcp.saved',
          message: `Saved global MCP connection ${body.name}`, actor: context.actor, requestId: context.requestId,
          payload: { name: body.name, tokenEnv: body.tokenEnv } }, options.database());
        options.json(res, result);
      } else options.json(res, { error: 'Method not allowed' }, 405);
      return true;
    }
    const check = /^\/api\/global-settings\/mcp\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/check$/.exec(pathname);
    if (check) {
      if (req.method !== 'POST') { options.json(res, { error: 'Method not allowed' }, 405); return true; }
      const snapshot = await mcp.list();
      const server = snapshot.servers.find(server => server.name === check[1]);
      if (!server) throw configurationError('Global MCP server not found', 404);
      const result = await runtime.check({ id: server.name, name: server.name, type: 'connection',
        mcpServer: server.name, enabled: server.enabled, version: snapshot.version });
      options.json(res, result);
      return true;
    }
    options.json(res, { error: 'Not found' }, 404);
    return true;
  };
}

module.exports = { createGlobalSettingsRoutes };
