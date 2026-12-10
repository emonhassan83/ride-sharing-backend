/**
 * Plan P2.1: an unhandled promise rejection is logged and counted, and the
 * process (with every connected socket) keeps running.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@src/app/modules/liveLogs/liveLogs.utils', () => ({ recordAppError: vi.fn() }));

import { handleUnhandledRejection } from '@src/app/utils/processErrorHandlers';
import { recordAppError } from '@src/app/modules/liveLogs/liveLogs.utils';
import { errorLogger } from '@src/app/config/logger.config';

describe('handleUnhandledRejection', () => {
  it('logs and records an app error, and does not exit', () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as any);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const err = new Error('write conflict');

    handleUnhandledRejection(err);

    expect(recordAppError).toHaveBeenCalledWith('api', 'Unhandled promise rejection', err);
    expect(errorLogger.error).toHaveBeenCalledWith(err);
    expect(exit).not.toHaveBeenCalled();
  });

  it('never throws, even if logging fails', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(recordAppError).mockImplementation(() => {
      throw new Error('redis down');
    });
    expect(() => handleUnhandledRejection('plain reason')).not.toThrow();
  });
});
