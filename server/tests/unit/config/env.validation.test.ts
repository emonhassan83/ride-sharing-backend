import { describe, expect, it, vi } from 'vitest';
import { assertEnv, validateEnv } from '@src/app/config/env.validation';

const valid = (): Record<string, string | undefined> => ({
  NODE_ENV: 'production',
  PORT: '8080',
  BACKEND_IP: '0.0.0.0',
  MONGODB_URL: 'mongodb://user:pass@host.docker.internal:27017/splitride',
  REDIS_HOST: 'redis',
  REDIS_PORT: '6379',
  REDIS_PASSWORD: 'x',
  JWT_ACCESS_SECRET: 'a'.repeat(40),
  JWT_REFRESH_SECRET: 'b'.repeat(40),
  JWT_ACCESS_EXPIRATION_TIME: '5d',
  JWT_REFRESH_EXPIRATION_TIME: '365d',
  BCRYPT_SALT_ROUNDS: '12',
  STRIPE_SECRET_KEY: 'sk_live_abc',
  FIREBASE_PROJECT_ID: 'p',
  FIREBASE_CLIENT_EMAIL: 'a@b.c',
  FIREBASE_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n',
  FCM_ANDROID_CHANNEL_ID: 'rides',
  GOOGLE_MAPS_API_KEY: 'k',
  TIME_ZONE: 'Europe/Nicosia',
  SERVER_URL: 'https://api.example.com/api/v1',
  CLIENT_URL: 'https://example.com',
  TWILIO_ACCOUNT_SID: 'AC1',
  TWILIO_AUTH_TOKEN: 't',
  TWILIO_PHONE_NUMBER: '+100',
  S3_ACCESS_KEY: 'a',
  S3_SECRET_KEY: 'b',
  S3_BUCKET_NAME: 'c',
  S3_REGION: 'd',
  SMTP_HOST: 'h',
  SMTP_PORT: '465',
  SMTP_USERNAME: 'u',
  SMTP_PASSWORD: 'p',
  EMAIL_FROM: 'f@x.y',
});

describe('validateEnv', () => {
  it('accepts a complete production environment without errors or warnings', () => {
    expect(validateEnv(valid())).toEqual({ errors: [], warnings: [] });
  });

  it.each([
    'PORT', 'MONGODB_URL', 'REDIS_HOST', 'JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET',
    'JWT_ACCESS_EXPIRATION_TIME', 'JWT_REFRESH_EXPIRATION_TIME', 'BCRYPT_SALT_ROUNDS',
    'STRIPE_SECRET_KEY', 'FIREBASE_PROJECT_ID', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY',
    'GOOGLE_MAPS_API_KEY', 'TIME_ZONE', 'SERVER_URL',
  ])('a missing %s is an error that names the variable', (key) => {
    const { errors } = validateEnv({ ...valid(), [key]: '  ' });
    expect(errors.some((e) => e.startsWith(`${key} is missing`))).toBe(true);
  });

  it('reports every problem at once', () => {
    const { errors } = validateEnv({ ...valid(), MONGODB_URL: undefined, REDIS_HOST: undefined, STRIPE_SECRET_KEY: undefined });
    expect(errors).toHaveLength(3);
  });

  it('rejects malformed values', () => {
    const { errors } = validateEnv({
      ...valid(),
      PORT: 'abc',
      MONGODB_URL: 'localhost:27017/db',
      BCRYPT_SALT_ROUNDS: '99',
      STRIPE_SECRET_KEY: 'pk_live_abc',
      FIREBASE_PRIVATE_KEY: 'not-a-key',
      TIME_ZONE: 'Mars/Phobos',
      REDIS_PORT: 'x',
    });
    expect(errors.join('\n')).toMatch(/PORT is not a valid port/);
    expect(errors.join('\n')).toMatch(/MONGODB_URL must start with mongodb/);
    expect(errors.join('\n')).toMatch(/BCRYPT_SALT_ROUNDS must be an integer/);
    expect(errors.join('\n')).toMatch(/STRIPE_SECRET_KEY does not look like/);
    expect(errors.join('\n')).toMatch(/FIREBASE_PRIVATE_KEY is not a PEM/);
    expect(errors.join('\n')).toMatch(/TIME_ZONE is not a valid IANA/);
    expect(errors.join('\n')).toMatch(/REDIS_PORT is not a number/);
  });

  it('accepts RIDE_TIME_ZONE instead of TIME_ZONE and the legacy S3 names', () => {
    const env: Record<string, string | undefined> = { ...valid(), TIME_ZONE: undefined, RIDE_TIME_ZONE: 'Asia/Dhaka' };
    for (const k of ['S3_ACCESS_KEY', 'S3_SECRET_KEY', 'S3_BUCKET_NAME', 'S3_REGION']) env[k] = undefined;
    Object.assign(env, { S3_BUCKET_ACCESS_KEY: 'a', S3_BUCKET_SECRET_ACCESS_KEY: 'b', AWS_BUCKET_NAME: 'c', AWS_REGION: 'd' });
    expect(validateEnv(env).errors).toEqual([]);
  });

  it('Twilio and S3 are required in production but only warn in development', () => {
    const env = { ...valid(), TWILIO_AUTH_TOKEN: undefined, S3_BUCKET_NAME: undefined };
    expect(validateEnv(env).errors).toHaveLength(2);
    const dev = validateEnv({ ...env, NODE_ENV: 'development' });
    expect(dev.errors).toEqual([]);
    expect(dev.warnings.join('\n')).toMatch(/TWILIO_AUTH_TOKEN is missing/);
  });

  it('optional variables only warn', () => {
    const { errors, warnings } = validateEnv({
      ...valid(), SMTP_HOST: undefined, CLIENT_URL: undefined, REDIS_PASSWORD: undefined, BACKEND_IP: undefined,
      STRIPE_SECRET_KEY: 'sk_test_abc', STRIPE_WEBHOOK_SECRET: 'wrong',
    });
    expect(errors).toEqual([]);
    expect(warnings.join('\n')).toMatch(/SMTP_HOST is not set/);
    expect(warnings.join('\n')).toMatch(/CLIENT_URL is not set/);
    expect(warnings.join('\n')).toMatch(/REDIS_PASSWORD is not set/);
    expect(warnings.join('\n')).toMatch(/TEST key while NODE_ENV=production/);
    expect(warnings.join('\n')).toMatch(/STRIPE_WEBHOOK_SECRET does not start with whsec_/);
  });

  it('never prints a value', () => {
    const env = { ...valid(), STRIPE_SECRET_KEY: 'pk_SECRETVALUE', MONGODB_URL: 'http://SECRETVALUE' };
    const { errors, warnings } = validateEnv(env);
    expect([...errors, ...warnings].join('\n')).not.toContain('SECRETVALUE');
  });
});

describe('assertEnv', () => {
  it('exits with code 1 and lists the problems when a required variable is missing', () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    assertEnv({ ...valid(), MONGODB_URL: undefined });
    expect(exit).toHaveBeenCalledWith(1);
    expect(error.mock.calls.flat().join('\n')).toMatch(/MONGODB_URL is missing/);
    exit.mockRestore();
    error.mockRestore();
  });

  it('does not exit for a valid environment', () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    assertEnv(valid());
    expect(exit).not.toHaveBeenCalled();
    exit.mockRestore();
    log.mockRestore();
  });
});
