import { describe, expect, it } from 'vitest';
import { buildChildProcessEnv } from '../src/config.js';

describe('buildChildProcessEnv (explicit allowlist for test child processes)', () => {
  const fakeParentEnv: NodeJS.ProcessEnv = {
    Path: 'C:\\fake\\bin',
    SystemRoot: 'C:\\Windows',
    TEMP: 'C:\\Temp',
    HOME: '/home/test',
    METRICS_TOKEN: 'parent_metrics_token_must_not_leak',
    SEC_USER_AGENT: 'Parent Corp parent@example.invalid',
    SLACK_ALERT_WEBHOOK_URL: 'https://hooks.slack.com/services/T0/B0/parent_must_not_leak',
    DATABASE_URL: 'postgres://parent:parent_pw_must_not_leak@host/db',
    MIGRATION_DATABASE_URL: 'postgres://owner:owner_pw_must_not_leak@host/db',
    FETCH_DB_PASSWORD: 'role_pw_must_not_leak',
  };

  it('forwards only allowlisted OS variables (case-insensitive) and never any application secret', () => {
    const env = buildChildProcessEnv({}, fakeParentEnv);
    expect(env).toEqual({
      Path: 'C:\\fake\\bin',
      SystemRoot: 'C:\\Windows',
      TEMP: 'C:\\Temp',
      HOME: '/home/test',
    });
    const serialized = JSON.stringify(env);
    expect(serialized).not.toContain('must_not_leak');
  });

  it('adds the explicitly named test variables, lets them override, and omits undefined ones', () => {
    const env = buildChildProcessEnv(
      {
        DATABASE_URL: 'postgres://u:fake@127.0.0.1:1/x',
        METRICS_TOKEN: '',
        HOME: '/override',
        SLACK_ALERT_WEBHOOK_URL: undefined,
      },
      fakeParentEnv,
    );
    expect(env['DATABASE_URL']).toBe('postgres://u:fake@127.0.0.1:1/x');
    expect(env['METRICS_TOKEN']).toBe('');
    expect(env['HOME']).toBe('/override');
    expect('SLACK_ALERT_WEBHOOK_URL' in env).toBe(false);
    expect(env['SEC_USER_AGENT']).toBeUndefined();
  });
});
