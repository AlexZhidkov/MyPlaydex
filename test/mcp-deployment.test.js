import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve('.');

describe('MCP Cloud Run & Firebase Hosting deployment configuration', () => {
  it('firebase.json rewrites /mcp to Cloud Run myplaydex-mcp before the ** SPA fallback', () => {
    const firebaseJson = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'firebase.json'), 'utf8')
    );
    const rewrites = firebaseJson.hosting?.rewrites || [];
    const mcpIndex = rewrites.findIndex((r) => r.source === '/mcp');
    const wildcardIndex = rewrites.findIndex(
      (r) => r.source === '**' && r.destination === '/index.html'
    );

    assert.ok(mcpIndex >= 0, 'firebase.json must define a /mcp rewrite');
    assert.ok(wildcardIndex > mcpIndex, '/mcp rewrite must precede ** SPA fallback');
    assert.deepEqual(rewrites[mcpIndex].run, {
      serviceId: 'myplaydex-mcp',
      region: 'australia-southeast1'
    });
  });

  it('Dockerfile builds a lean production image with npm ci --omit=dev and starts src/mcp/index.js', () => {
    const dockerfilePath = path.join(REPO_ROOT, 'Dockerfile');
    assert.ok(fs.existsSync(dockerfilePath), 'Dockerfile must exist at repo root');

    const dockerfile = fs.readFileSync(dockerfilePath, 'utf8');
    assert.match(dockerfile, /FROM\s+node:/);
    assert.match(dockerfile, /npm\s+ci\s+--omit=dev/);
    assert.match(dockerfile, /COPY\s+src\/mcp\s+/);
    assert.match(dockerfile, /COPY\s+public\/shared\s+/);
    assert.match(dockerfile, /CMD\s+\["node",\s*"src\/mcp\/index\.js"\]/);
  });

  it('.dockerignore excludes dev artifacts, tests, and local secrets', () => {
    const dockerignorePath = path.join(REPO_ROOT, '.dockerignore');
    assert.ok(fs.existsSync(dockerignorePath), '.dockerignore must exist at repo root');

    const lines = fs
      .readFileSync(dockerignorePath, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    for (const required of ['node_modules', '.git', '.env', 'test']) {
      assert.ok(lines.includes(required), `.dockerignore must exclude ${required}`);
    }
  });

  it('package.json defines mcp:start and deploy:mcp scripts and docs/mcp-deployment.md documents deployment', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')
    );
    assert.equal(pkg.scripts['mcp:start'], 'node src/mcp/index.js');
    assert.ok(pkg.scripts['deploy:mcp'], 'package.json must define deploy:mcp script');
    assert.match(pkg.scripts['deploy:mcp'], /gcloud run deploy myplaydex-mcp/);
    assert.match(pkg.scripts['deploy:mcp'], /--project myplaydex/);
    assert.match(pkg.scripts['deploy:mcp'], /--region australia-southeast1/);

    const docPath = path.join(REPO_ROOT, 'docs/mcp-deployment.md');
    assert.ok(fs.existsSync(docPath), 'docs/mcp-deployment.md must exist');
    const doc = fs.readFileSync(docPath, 'utf8');
    assert.match(doc, /https:\/\/myplaydex\.web\.app\/mcp/);
    assert.match(doc, /deploy:mcp/);
    assert.match(doc, /deploy:hosting/);
  });
});
