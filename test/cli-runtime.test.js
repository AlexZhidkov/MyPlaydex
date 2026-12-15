import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  createGeminiClientForCli,
  getCliFlagValue,
  loadDotEnv,
  parseSharedCliFlags,
  withCliRuntime
} from '../src/cli-runtime.js';

describe('CLI Runtime', () => {
  it('Seam 1: getCliFlagValue parses both --flag=value (preserving =) and --flag value', () => {
    assert.equal(getCliFlagValue(['--project=my=proj'], 'project'), 'my=proj');
    assert.equal(getCliFlagValue(['--project', 'myplaydex'], 'project'), 'myplaydex');
    assert.equal(getCliFlagValue(['--project', '--dry-run'], 'project'), undefined);
    assert.equal(getCliFlagValue(['--other=1'], 'project'), undefined);
  });

  it('Seam 2: parseSharedCliFlags parses dry-run, firestore, and gemini flags with env fallback for maxMarkdownChars', () => {
    const parsed = parseSharedCliFlags(
      [
        '--apply',
        '--use-adc',
        '--project=myplaydex',
        '--model',
        'gemini-2.5-flash',
        '--gemini-tier=standard',
        '--gemini-fallback-standard',
        '--gemini-timeout-ms=45000',
        '--gemini-max-markdown-chars=22000'
      ],
      { GEMINI_MAX_MARKDOWN_CHARS: '500' }
    );

    assert.deepEqual(parsed, {
      dryRun: false,
      apply: true,
      useAdc: true,
      project: 'myplaydex',
      noLlm: false,
      model: 'gemini-2.5-flash',
      gemini: {
        serviceTier: 'standard',
        fallbackToStandard: true,
        timeoutMs: 45000
      },
      maxMarkdownChars: 22000
    });

    const fromEnv = parseSharedCliFlags(['--no-llm', '--no-gemini-fallback-standard'], {
      GEMINI_MAX_MARKDOWN_CHARS: '900'
    });
    assert.equal(fromEnv.noLlm, true);
    assert.equal(fromEnv.dryRun, true);
    assert.equal(fromEnv.gemini.fallbackToStandard, false);
    assert.equal(fromEnv.maxMarkdownChars, 900);
  });

  it('Seam 3: createGeminiClientForCli suppresses client on --no-llm, forwards --model/--gemini-* overrides, and honors options.geminiClient', () => {
    const disabled = createGeminiClientForCli({
      argv: ['--no-llm'],
      env: { GEMINI_API_KEY: 'test-key' },
      logger: { warn() {}, error() {} }
    });
    assert.equal(disabled, null);

    const enabled = createGeminiClientForCli({
      argv: ['--model=gemini-custom', '--gemini-tier=standard', '--gemini-timeout-ms=12000'],
      env: { GEMINI_API_KEY: 'test-key' },
      logger: { warn() {}, error() {} }
    });
    assert.ok(enabled);
    assert.equal(enabled.model, 'gemini-custom');
    assert.equal(enabled.serviceTier, 'standard');
    assert.equal(enabled.timeoutMs, 12000);

    const injected = { custom: true };
    assert.equal(
      createGeminiClientForCli({
        argv: ['--no-llm'],
        env: { GEMINI_API_KEY: 'test-key' },
        options: { geminiClient: injected }
      }),
      injected
    );
  });

  it('Seam 4: loadDotEnv reads .env without overwriting existing env vars and ignores ENOENT', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-cli-rt-'));
    try {
      const envPath = path.join(tmpDir, '.env');
      await fs.writeFile(
        envPath,
        '# comment\nFOO=from_file\nBAR="quoted=val"\nEXISTING=ignored\n',
        'utf8'
      );
      const targetEnv = { EXISTING: 'keep_me' };
      await loadDotEnv(envPath, targetEnv);
      assert.equal(targetEnv.FOO, 'from_file');
      assert.equal(targetEnv.BAR, 'quoted=val');
      assert.equal(targetEnv.EXISTING, 'keep_me');

      await loadDotEnv(path.join(tmpDir, 'missing.env'), targetEnv);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('Seam 5: withCliRuntime terminates owned db on success and error, and does not terminate injected firestoreEnv', async () => {
    let ownedTerminated = 0;
    const silentLogger = { log() {}, warn() {}, error() {}, info() {} };

    await assert.rejects(
      () => withCliRuntime(
        {
          logFile: 'test.log',
          argv: ['--apply', '--no-llm'],
          env: { GEMINI_API_KEY: 'test-key' },
          needsGemini: true,
          options: {
            logger: silentLogger,
            initFirestore: async () => ({
              dryRun: false,
              db: {
                collection() { return {}; },
                async terminate() { ownedTerminated += 1; }
              }
            }),
            createAdapter: ({ dryRun }) => ({ dryRun })
          }
        },
        async ({ geminiClient, effectiveDryRun }) => {
          assert.equal(geminiClient, null);
          assert.equal(effectiveDryRun, false);
          throw new Error('boom');
        }
      ),
      /boom/
    );
    assert.equal(ownedTerminated, 1);

    let injectedTerminated = 0;
    const result = await withCliRuntime(
      {
        logFile: 'test.log',
        argv: ['--dry-run'],
        env: {},
        options: {
          logger: silentLogger,
          firestoreEnv: {
            dryRun: true,
            db: {
              collection() { return {}; },
              async terminate() { injectedTerminated += 1; }
            }
          },
          createAdapter: ({ dryRun }) => ({ dryRun })
        }
      },
      async ({ effectiveDryRun }) => ({ ok: true, effectiveDryRun })
    );
    assert.deepEqual(result, { ok: true, effectiveDryRun: true });
    assert.equal(injectedTerminated, 0);

    let capturedRequireCreds;
    const liveResult = await withCliRuntime(
      {
        logFile: 'test.log',
        argv: [],
        env: {},
        defaultDryRun: false,
        options: {
          logger: silentLogger,
          initFirestore: async (_env, opts) => {
            capturedRequireCreds = opts.requireCredentials;
            return {
              dryRun: false,
              db: {
                collection() { return {}; },
                async terminate() {}
              }
            };
          },
          createAdapter: ({ dryRun }) => ({ dryRun })
        }
      },
      async ({ adapter, effectiveDryRun }) => ({ adapterDryRun: adapter.dryRun, effectiveDryRun })
    );
    assert.equal(capturedRequireCreds, true);
    assert.deepEqual(liveResult, { adapterDryRun: false, effectiveDryRun: false });
  });
});
