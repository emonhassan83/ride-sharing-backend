/**
 * Imported first by server.ts, before any module that reads the environment
 * (Firebase, Stripe and others throw unclear errors at import time when a value
 * is missing). Loads .env, then validates it.
 */
import './app/config/env.config';
import { assertEnv } from './app/config/env.validation';

assertEnv();
