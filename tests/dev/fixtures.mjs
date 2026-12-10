import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
export function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'human-isolation-'));
  const dev = path.join(base, 'dev');
  const prod = path.join(base, 'prod');
  fs.mkdirSync(dev); fs.mkdirSync(prod);
  fs.writeFileSync(path.join(dev, 'persona.md'), 'test persona');
  fs.writeFileSync(path.join(dev, 'config.json'), '{}');
  return {
    workspaceRoot: dev, productionRoot: prod, configPath: path.join(dev, 'config.json'),
    dshHome: path.join(dev, 'dsh-home'), agentApiUrl: 'http://127.0.0.1:32482',
    occupiedPorts: [3080, 3081, 3100, 31400, 31401, 8765], layer: 'D1',
    config: {
      dsh: { baseUrl: 'http://127.0.0.1:32480', sessionCwd: path.join(dev, 'state'), authToken: '' },
      onebot: { listenHost: '127.0.0.1', listenPort: 32481, httpUrl: 'http://127.0.0.1:32484', accessToken: 'dev-onebot', inboundToken: 'dev-inbound' },
      agentApi: { host: '127.0.0.1', port: 32482 },
      console: { enabled: false, host: '127.0.0.1', port: 32483, token: 'dev-console' },
      backend: { mode: 'none', baseUrl: '', pathMap: {} },
      voice: { personaFile: path.join(dev, 'persona.md'), personaFallbackFile: path.join(dev, 'persona.md') },
      knowledge: { file: path.join(dev, 'state/knowledge.json') },
      stickers: { dir: path.join(dev, 'stickers') },
      log: { auditPath: path.join(dev, 'state/audit.log') },
    },
  };
}
