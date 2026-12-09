const { connectorError, createConnectorStore } = require('./connectors');
const { createConnectorRuntime } = require('./connector-runtime');

function createConnectorRoutes(options) {
  const store = options.store || createConnectorStore(options);
  const runtime = options.runtime || createConnectorRuntime({ environmentValues: options.environmentValues });
  return async function connectorRoutes(req, res, pathname, context) {
    if (pathname !== '/api/connectors' && !pathname.startsWith('/api/connectors/')) return false;
    if (pathname === '/api/connectors') {
      if (req.method === 'GET') options.json(res, store.list());
      else if (req.method === 'POST') options.json(res, store.create(await options.readBody(req), context), 201);
      else options.json(res, { error: 'Method not allowed' }, 405);
      return true;
    }
    const match = /^\/api\/connectors\/([^/]+)(?:\/(check|authorize|complete))?$/.exec(pathname);
    if (!match) { options.json(res, { error: 'Not found' }, 404); return true; }
    let id;
    try { id = decodeURIComponent(match[1]); } catch { throw connectorError('Invalid connector ID'); }
    const action = match[2];
    if (!action) {
      if (req.method === 'GET') options.json(res, store.get(id));
      else if (req.method === 'PUT') options.json(res, store.update(id, await options.readBody(req), context));
      else if (req.method === 'DELETE') {
        const body = await options.readBody(req);
        store.remove(id, body?.version, context);
        options.json(res, { ok: true });
      } else options.json(res, { error: 'Method not allowed' }, 405);
      return true;
    }
    if (req.method !== 'POST') { options.json(res, { error: 'Method not allowed' }, 405); return true; }
    options.assertWritable(options.database());
    const connector = store.get(id);
    if (action === 'authorize') {
      const result = await runtime.authorize(connector);
      if (store.get(id).version !== connector.version) throw connectorError('Connector changed; reopen authorization', 409);
      options.audit({ scope: 'connectors', entityType: 'connector', entityId: id, kind: 'connector.authorization.opened',
        message: `Opened manual authorization for ${connector.name}`, actor: context.actor, requestId: context.requestId }, options.database());
      options.json(res, result);
    } else {
      const result = await runtime[action === 'complete' ? 'complete' : 'check'](connector);
      options.json(res, store.saveCheck(id, connector.version, result, context));
    }
    return true;
  };
}

module.exports = { createConnectorRoutes };
