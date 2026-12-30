const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('docker workflow runs the test suite before publishing an image', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'docker.yml'), 'utf8');
  const testIndex = workflow.indexOf('npm test');
  const buildIndex = workflow.indexOf('docker/build-push-action');

  assert.ok(testIndex > 0, 'workflow should run npm test');
  assert.ok(buildIndex > 0, 'workflow should build and push the image');
  assert.ok(testIndex < buildIndex, 'tests must run before image publishing');
});

test('production Docker image includes runtime utility modules', () => {
  const dockerfile = fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8');

  assert.match(dockerfile, /COPY --from=builder \/app\/utils \.\/utils/, 'Dockerfile must copy utils into production image');
});

test('docker image records the source revision for admin update checks', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'docker.yml'), 'utf8');
  const dockerfile = fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8');

  assert.match(dockerfile, /ARG APP_REVISION=unknown/);
  assert.match(dockerfile, /ENV APP_REVISION=\$\{APP_REVISION\}/);
  assert.match(workflow, /build-args:/);
  assert.match(workflow, /APP_REVISION=\$\{\{ github\.sha \}\}/);
});

test('published digest probe checks compression, preview isolation and durable crawler activity offline', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'docker.yml'), 'utf8');
  assert.match(workflow, /--network none/);
  assert.match(workflow, /content-encoding/);
  assert.match(workflow, /PRAGMA quick_check/);
  assert.match(workflow, /crawl_stats/);
  assert.match(workflow, /assert\.doesNotMatch\(await repeat\.text\(\), \/noindex/);
});
