const dns = require('node:dns').promises;
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { connectorError, connectorUrl } = require('./connectors');

const blockedIpv4 = new net.BlockList();
const blockedIpv6 = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16], ['224.0.0.0', 3],
]) blockedIpv4.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['::', 96], ['::ffff:0:0', 96], ['fe80::', 10], ['ff00::', 8]]) {
  blockedIpv6.addSubnet(address, prefix, 'ipv6');
}

function blockedAddress(address) {
  const family = net.isIP(address);
  return !family || (family === 4 ? blockedIpv4.check(address, 'ipv4') : blockedIpv6.check(address, 'ipv6'));
}

async function connectorRequest(address, options = {}) {
  const url = new URL(connectorUrl(address, true));
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let request, timedOut = false, deadline;
  const timeoutError = new Error('Connector request timed out');
  const expired = new Promise((_, reject) => {
    deadline = setTimeout(() => {
      timedOut = true;
      request?.destroy(timeoutError);
      reject(timeoutError);
    }, options.timeoutMs || 10000);
  });
  const exchange = async () => {
    const addresses = await dns.lookup(host, { all: true });
    if (timedOut) throw timeoutError;
    if (!addresses.length || !options.trusted && addresses.some(value => blockedAddress(value.address))) {
      throw connectorError('Loopback, link-local and metadata endpoints are not supported', 400);
    }
    const resolved = addresses[0];
    return new Promise((resolve, reject) => {
      request = (url.protocol === 'https:' ? https : http).request(url, {
        method: options.method || (options.body ? 'POST' : 'GET'),
        headers: { accept: 'application/json', ...options.headers },
        lookup(_hostname, lookupOptions, callback) {
          if (lookupOptions?.all) callback(null, [resolved]);
          else callback(null, resolved.address, resolved.family);
        },
      }, response => {
        let text = '';
        const complete = body => {
          resolve({ status: response.statusCode, headers: response.headers, text: body });
        };
        response.setEncoding('utf8');
        response.on('data', chunk => {
          text += chunk;
          if (Buffer.byteLength(text) > 1024 * 1024) {
            request.destroy(new Error('Connector response exceeds size limit'));
            return;
          }
          if (String(response.headers['content-type']).includes('text/event-stream') && options.messageId != null) {
            for (const block of text.split(/\r?\n\r?\n/).slice(0, -1)) {
              const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
              try {
                const message = JSON.parse(data);
                if (message.id === options.messageId) { complete(JSON.stringify(message)); response.destroy(); return; }
              } catch {}
            }
          }
        });
        response.on('end', () => complete(text));
        response.on('error', reject);
      });
      request.once('error', reject);
      if (options.body) request.write(JSON.stringify(options.body));
      request.end();
    });
  };
  try { return await Promise.race([exchange(), expired]); }
  finally { clearTimeout(deadline); }
}

module.exports = { connectorRequest, blockedAddress };
