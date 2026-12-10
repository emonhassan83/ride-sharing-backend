/**
 * Startup environment validation.
 *
 * `validateEnv` is pure (takes an env object, returns errors and warnings) so it
 * can be unit tested. `assertEnv` is called first thing by `src/bootstrap.ts`:
 * it prints every problem at once and exits with code 1 when a required
 * variable is missing or malformed. Optional variables only warn, with the
 * feature that will not work.
 *
 * Values are never printed, only names.
 */
type TEnv = Record<string, string | undefined>;

export type TEnvReport = { errors: string[]; warnings: string[] };

const has = (env: TEnv, key: string) => String(env[key] ?? '').trim() !== '';
const first = (env: TEnv, keys: string[]) => keys.find((k) => has(env, k));

const isValidTimeZone = (raw: string): boolean => {
  const cleaned = raw.trim().replace(/^['"]|['"]$/g, '');
  // Aliases accepted by resolveTimeZone() in env.config.ts.
  if (['cyprus', 'nicosia', 'bangladesh', 'dhaka'].includes(cleaned.toLowerCase())) return true;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: cleaned });
    return true;
  } catch {
    return false;
  }
};

export const validateEnv = (env: TEnv = process.env): TEnvReport => {
  const errors: string[] = [];
  const warnings: string[] = [];
  const isProduction = env.NODE_ENV === 'production';

  const need = (key: string, why: string) => {
    if (!has(env, key)) errors.push(`${key} is missing (${why})`);
  };
  /** Required in production; a warning elsewhere (mocked or unused in development). */
  const requireInProduction = (keys: string[], why: string, label = keys.join(' / ')) => {
    if (first(env, keys)) return;
    (isProduction ? errors : warnings).push(`${label} is missing (${why})`);
  };
  const warn = (key: string, consequence: string) => {
    if (!has(env, key)) warnings.push(`${key} is not set: ${consequence}`);
  };

  // ── Core ────────────────────────────────────────────────────────────────
  need('PORT', 'HTTP and Socket.IO port');
  if (has(env, 'PORT') && !(Number(env.PORT) > 0 && Number(env.PORT) < 65536)) {
    errors.push('PORT is not a valid port number');
  }
  warn('BACKEND_IP', 'the server listens on all interfaces (inside Docker it must be 0.0.0.0 or unset)');
  if (!has(env, 'NODE_ENV')) {
    warnings.push('NODE_ENV is not set: the server uses production-safe behaviour, set NODE_ENV=production');
  }

  // ── MongoDB ─────────────────────────────────────────────────────────────
  need('MONGODB_URL', 'MongoDB connection string');
  if (has(env, 'MONGODB_URL') && !/^mongodb(\+srv)?:\/\//.test(String(env.MONGODB_URL).trim())) {
    errors.push('MONGODB_URL must start with mongodb:// or mongodb+srv://');
  }

  // ── Redis ───────────────────────────────────────────────────────────────
  need('REDIS_HOST', 'Redis host: cache, OTPs, driver locations, BullMQ queues');
  if (!has(env, 'REDIS_PORT')) warnings.push('REDIS_PORT is not set: using 6379');
  else if (!(Number(env.REDIS_PORT) > 0)) errors.push('REDIS_PORT is not a number');
  if (isProduction) warn('REDIS_PASSWORD', 'Redis is used without a password');

  // ── JWT / passwords ─────────────────────────────────────────────────────
  need('JWT_ACCESS_SECRET', 'signs access tokens and socket handshakes');
  need('JWT_REFRESH_SECRET', 'signs refresh tokens');
  need('JWT_ACCESS_EXPIRATION_TIME', 'access token lifetime, e.g. 5d');
  need('JWT_REFRESH_EXPIRATION_TIME', 'refresh token lifetime, e.g. 365d');
  for (const key of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET']) {
    if (isProduction && has(env, key) && String(env[key]).length < 32) {
      warnings.push(`${key} is shorter than 32 characters`);
    }
  }
  need('BCRYPT_SALT_ROUNDS', 'password hashing cost, e.g. 12');
  if (has(env, 'BCRYPT_SALT_ROUNDS')) {
    const rounds = Number(env.BCRYPT_SALT_ROUNDS);
    if (!Number.isInteger(rounds) || rounds < 4 || rounds > 15) {
      errors.push('BCRYPT_SALT_ROUNDS must be an integer between 4 and 15');
    }
  }

  // ── Stripe ──────────────────────────────────────────────────────────────
  need('STRIPE_SECRET_KEY', 'card holds, captures, refunds, driver payouts');
  if (has(env, 'STRIPE_SECRET_KEY')) {
    const key = String(env.STRIPE_SECRET_KEY).trim();
    if (!/^(sk|rk)_(test|live)_/.test(key)) {
      errors.push('STRIPE_SECRET_KEY does not look like a Stripe secret key (sk_live_… / sk_test_…)');
    } else if (isProduction && /^(sk|rk)_test_/.test(key)) {
      warnings.push('STRIPE_SECRET_KEY is a TEST key while NODE_ENV=production: no real money moves');
    }
  }
  // No code path reads the webhook secret (the server has no Stripe webhook
  // endpoint; payment state is read from the Stripe API). Only its format is
  // checked, so a pasted wrong value is noticed.
  if (has(env, 'STRIPE_WEBHOOK_SECRET') && !String(env.STRIPE_WEBHOOK_SECRET).trim().startsWith('whsec_')) {
    warnings.push('STRIPE_WEBHOOK_SECRET does not start with whsec_ (the server has no webhook endpoint yet, so it is unused)');
  }

  // ── Firebase (push notifications) ───────────────────────────────────────
  need('FIREBASE_PROJECT_ID', 'FCM push notifications');
  need('FIREBASE_CLIENT_EMAIL', 'FCM push notifications');
  need('FIREBASE_PRIVATE_KEY', 'FCM push notifications');
  if (has(env, 'FIREBASE_PRIVATE_KEY') && !String(env.FIREBASE_PRIVATE_KEY).includes('PRIVATE KEY')) {
    errors.push('FIREBASE_PRIVATE_KEY is not a PEM private key (expected "-----BEGIN PRIVATE KEY-----…")');
  }
  warn('FCM_ANDROID_CHANNEL_ID', 'Android pushes use the default notification channel');

  // ── Google Maps ─────────────────────────────────────────────────────────
  need('GOOGLE_MAPS_API_KEY', 'distance, ETA and route for fares and matching');

  // ── Time zone ───────────────────────────────────────────────────────────
  const tzKey = first(env, ['TIME_ZONE', 'RIDE_TIME_ZONE']);
  if (!tzKey) {
    errors.push('TIME_ZONE is missing (ride schedules and cron jobs run in this zone, e.g. Europe/Nicosia)');
  } else {
    for (const key of ['TIME_ZONE', 'RIDE_TIME_ZONE']) {
      if (has(env, key) && !isValidTimeZone(String(env[key]))) {
        errors.push(`${key} is not a valid IANA time zone`);
      }
    }
  }

  // ── URLs ────────────────────────────────────────────────────────────────
  need('SERVER_URL', 'public base URL used in Stripe onboarding return links');
  warn('CLIENT_URL', 'links back to the web client are broken');

  // ── SMS, storage, email ─────────────────────────────────────────────────
  for (const key of ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_PHONE_NUMBER']) {
    requireInProduction([key], 'login and ride-start OTPs by SMS');
  }
  requireInProduction(['S3_ACCESS_KEY', 'S3_BUCKET_ACCESS_KEY'], 'file uploads (profile photos, KYC documents)');
  requireInProduction(['S3_SECRET_KEY', 'S3_BUCKET_SECRET_ACCESS_KEY'], 'file uploads');
  requireInProduction(['S3_BUCKET_NAME', 'AWS_BUCKET_NAME'], 'file uploads');
  requireInProduction(['S3_REGION', 'AWS_REGION'], 'file uploads');
  for (const key of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USERNAME', 'SMTP_PASSWORD', 'EMAIL_FROM']) {
    warn(key, 'e-mails sent directly by the server fail (queued e-mails use worker/.env)');
  }

  return { errors, warnings };
};

/** Prints the report and exits with code 1 when a required variable is wrong. */
export const assertEnv = (env: TEnv = process.env): void => {
  const { errors, warnings } = validateEnv(env);
  for (const w of warnings) console.warn(`⚠️  [env] ${w}`);
  if (errors.length === 0) {
    console.log(`✅ [env] Environment validated (${warnings.length} warning(s))`);
    return;
  }
  console.error(`\n❌ [env] The server cannot start: ${errors.length} problem(s) in server/.env`);
  for (const e of errors) console.error(`   - ${e}`);
  console.error('   Fix the values above and start again.\n');
  process.exit(1);
};
