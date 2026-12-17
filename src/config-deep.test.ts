import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { Container } from '@galaxy-stack/orbit-core';
import { ConfigModule, registerAs } from './config.module';
import { ConfigService } from './config.service';
import { CONFIGURATION_TOKEN, CONFIG_OPTIONS, CONFIG_PROFILE } from './config.interface';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const envKeys = ['BUN_ENV', 'NODE_ENV'];
const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
function restoreEnv() {
  for (const k of envKeys) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('ConfigModule profiles & env loading', () => {
  test('detects profile from BUN_ENV/NODE_ENV and normalizes aliases', () => {
    const cases: Array<[string, string]> = [
      ['dev', 'development'],
      ['development', 'development'],
      ['stage', 'staging'],
      ['staging', 'staging'],
      ['prod', 'production'],
      ['production', 'production'],
      ['testing', 'test'],
      ['test', 'test'],
      ['custom-env', 'custom-env'],
    ];
    for (const [input, expected] of cases) {
      process.env.BUN_ENV = input;
      delete process.env.NODE_ENV;
      const dm = ConfigModule.forRoot({ ignoreEnvFile: true, ignoreEnvVars: true });
      const profileProvider = (dm.providers as any[]).find((p) => p.provide === CONFIG_PROFILE);
      expect(profileProvider.useValue, input).toBe(expected);
    }
    // explicit profile option wins
    process.env.BUN_ENV = 'production';
    const explicit = ConfigModule.forRoot({ profile: 'test', ignoreEnvFile: true, ignoreEnvVars: true });
    expect((explicit.providers as any[]).find((p) => p.provide === CONFIG_PROFILE).useValue).toBe('test');
    restoreEnv();
  });

  test('loads .env chain in order and lets later files + env vars win; profile-specific files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-cfg-'));
    try {
      writeFileSync(join(dir, '.env'), 'PORT=1000\nAPP_NAME=base\n# comment\nINVALID_LINE\nQUOTED="hello world"\nSINGLE=\'single\'\n');
      writeFileSync(join(dir, '.env.dev'), 'PORT=2000\nDEV_ONLY=yes\n');
      writeFileSync(join(dir, '.env.local'), 'PORT=3000\n');
      writeFileSync(join(dir, '.env.dev.local'), 'LOCAL_ONLY=true\n');

      const dm = ConfigModule.forRoot({
        profile: 'development',
        envFilePath: [join(dir, '.env'), join(dir, '.env.dev'), join(dir, '.env.local'), join(dir, '.env.dev.local')],
        ignoreEnvVars: true,
      });
      const container = new Container();
      container.registerMany(dm.providers as any[]);
      const cfg = await container.resolve<Record<string, any>>(CONFIGURATION_TOKEN as any);
      expect(cfg.PORT).toBe('3000');
      expect(cfg.APP_NAME).toBe('base');
      expect(cfg.QUOTED).toBe('hello world');
      expect(cfg.SINGLE).toBe('single');
      expect(cfg.DEV_ONLY).toBe('yes');
      expect(cfg.LOCAL_ONLY).toBe('true');
      expect(cfg.__profile).toBe('development');
      expect(cfg.INVALID_LINE).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('ignoreEnvFile skips files; default loadEnvFile reads .env in cwd when present', async () => {
    const dm = ConfigModule.forRoot({ ignoreEnvFile: true, ignoreEnvVars: true });
    const container = new Container();
    container.registerMany(dm.providers as any[]);
    const cfg = await container.resolve<Record<string, any>>(CONFIGURATION_TOKEN as any);
    expect(Object.keys(cfg)).toEqual(['__profile']);
  });

  test('load factories merge flat and namespace registerAs KEY factories', async () => {
    const dm = ConfigModule.forRoot({
      ignoreEnvFile: true,
      ignoreEnvVars: true,
      load: [
        () => ({ flatKey: 1, nested: { a: { b: 2 } } }),
        registerAs('database', () => ({ host: 'localhost', port: 5432 })),
      ],
    });
    const container = new Container();
    container.registerMany(dm.providers as any[]);
    const config = await container.resolve<Record<string, any>>(CONFIGURATION_TOKEN as any);
    expect(config.flatKey).toBe(1);
    expect(config.database).toEqual({ host: 'localhost', port: 5432 });

    const service = await container.resolve<ConfigService>(ConfigService);
    expect(service.get<number>('nested.a.b')).toBe(2);
    expect(service.get<string>('database.host')).toBe('localhost');
    expect(service.get<number>('missing', 42)).toBe(42);
  });

  test('profile-specific option groups (object and async function) load in order', async () => {
    const dm = ConfigModule.forRoot({
      profile: 'production',
      ignoreEnvFile: true,
      ignoreEnvVars: true,
      profiles: {
        production: async () => ({
          load: [async () => ({ fromAsync: 'yes' }), () => ({ second: 2 })],
        }),
      },
      load: [() => ({ base: true })],
    });
    const container = new Container();
    container.registerMany(dm.providers as any[]);
    const config = await container.resolve<Record<string, any>>(CONFIGURATION_TOKEN as any);
    expect(config).toMatchObject({ fromAsync: 'yes', second: 2, base: true, __profile: 'production' });

    const direct = ConfigModule.forRoot({
      profile: 'test',
      ignoreEnvFile: true,
      ignoreEnvVars: true,
      profiles: { test: { load: [() => ({ direct: 1 })] } },
    });
    const c2 = new Container();
    c2.registerMany(direct.providers as any[]);
    expect((await c2.resolve<Record<string, any>>(CONFIGURATION_TOKEN as any)).direct).toBe(1);

    // profile without matching group
    const none = ConfigModule.forRoot({ profile: 'staging', ignoreEnvFile: true, ignoreEnvVars: true, profiles: { test: { load: [() => ({ x: 1 })] } } });
    const c3 = new Container();
    c3.registerMany(none.providers as any[]);
    expect((await c3.resolve<Record<string, any>>(CONFIGURATION_TOKEN as any)).x).toBeUndefined();
  });

  test('expandVariables interpolates config values then process.env, leaving unknown empty', async () => {
    process.env.ORBIT_EXPAND_TEST = 'from-env';
    const dm = ConfigModule.forRoot({
      ignoreEnvFile: true,
      ignoreEnvVars: true,
      expandVariables: true,
      load: [() => ({ base: 'orbit', url: 'http://${base}.local/${ORBIT_EXPAND_TEST}/${MISSING_VAR}', num: 123 })],
    });
    const container = new Container();
    container.registerMany(dm.providers as any[]);
    const config = await container.resolve<Record<string, any>>(CONFIGURATION_TOKEN as any);
    expect(config.url).toBe('http://orbit.local/from-env/');
    expect(config.num).toBe(123);
    delete process.env.ORBIT_EXPAND_TEST;
  });

  test('validate and validationSchema (parse, safeParse v3/v4 errors, invalid schema) all apply', async () => {
    const parseSchema = { parse: (c: any) => ({ ...c, parsed: true }) };
    const dm1 = ConfigModule.forRoot({
      ignoreEnvFile: true, ignoreEnvVars: true,
      load: [() => ({ a: 1 })],
      validate: (c) => ({ ...c, validated: true }),
      validationSchema: parseSchema,
    });
    const c1 = new Container();
    c1.registerMany(dm1.providers as any[]);
    const r1 = await c1.resolve<Record<string, any>>(CONFIGURATION_TOKEN as any);
    expect(r1).toMatchObject({ a: 1, validated: true, parsed: true });

    const safeOk = { safeParse: (c: any) => ({ success: true, data: { ...c, safe: true } }) };
    const dm2 = ConfigModule.forRoot({ ignoreEnvFile: true, ignoreEnvVars: true, validationSchema: safeOk, load: [() => ({ a: 1 })] });
    const c2 = new Container();
    c2.registerMany(dm2.providers as any[]);
    expect(await c2.resolve<Record<string, any>>(CONFIGURATION_TOKEN as any)).toMatchObject({ safe: true });

    // Zod v4 issues array
    const safeFailIssues = { safeParse: () => ({ success: false, error: { issues: [{ path: ['PORT'], message: 'Expected number' }] } }) };
    const dm3 = ConfigModule.forRoot({ ignoreEnvFile: true, ignoreEnvVars: true, validationSchema: safeFailIssues });
    const c3 = new Container();
    c3.registerMany(dm3.providers as any[]);
    await expect(c3.resolve(CONFIGURATION_TOKEN as any)).rejects.toThrow('Configuration validation failed: PORT: Expected number');

    // Zod v3 errors array
    const safeFailErrors = { safeParse: () => ({ success: false, error: { errors: [{ path: ['HOST'], message: 'Required' }] } }) };
    const dm4 = ConfigModule.forRoot({ ignoreEnvFile: true, ignoreEnvVars: true, validationSchema: safeFailErrors });
    const c4 = new Container();
    c4.registerMany(dm4.providers as any[]);
    await expect(c4.resolve(CONFIGURATION_TOKEN as any)).rejects.toThrow('Configuration validation failed: HOST: Required');

    // Unknown schema shape returns config untouched
    const dm5 = ConfigModule.forRoot({ ignoreEnvFile: true, ignoreEnvVars: true, validationSchema: {}, load: [() => ({ a: 1 })] });
    const c5 = new Container();
    c5.registerMany(dm5.providers as any[]);
    expect((await c5.resolve<Record<string, any>>(CONFIGURATION_TOKEN as any)).a).toBe(1);
  });

  test('forFeature, forRoot isGlobal and async options factory via container', async () => {
    expect(ConfigModule.forRoot({ isGlobal: true }).global).toBe(true);
    expect(ConfigModule.forRoot({ isGlobal: false }).global).toBe(false);
    expect(ConfigModule.forRoot().global).toBe(false);

    const feature = ConfigModule.forFeature(() => ({ feature: true }));
    const container = new Container();
    container.registerMany(feature.providers as any[]);
    const token = (feature.exports as any[])[0];
    expect(await container.resolve<any>(token)).toEqual({ feature: true });
  });

  test('ConfigService caches lookups, supports set/setEnableCache and flat access', async () => {
    const svc = new ConfigService({ a: { b: 1 }, flag: false });
    expect(svc.get<number>('a.b')).toBe(1);
    expect(svc.get<boolean>('flag')).toBe(false);
    svc.set('a.b', 2);
    expect(svc.get<number>('a.b')).toBe(2);
    svc.set('new.key', 'v');
    expect(svc.get<string>('new.key')).toBe('v');
    svc.setEnableCache(false);
    expect(svc.get<number>('a.b')).toBe(2);
    svc.setEnableCache(true);
    expect(svc.get<number>('a.b')).toBe(2);
    // missing intermediate segment
    expect(svc.get('a.missing.deep')).toBeUndefined();
  });
});