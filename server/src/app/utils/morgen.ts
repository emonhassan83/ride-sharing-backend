import { Request, Response } from 'express';
import morgan from 'morgan';
import { errorLogger, logger } from '../config/logger.config';
import { config } from '../config/env.config';

// Never write credential-bearing query params (e.g. ?token= on internal log
// routes) to the log files.
morgan.token('url', (req: Request) =>
  String(req.originalUrl || req.url || '').replace(
    /([?&](?:token|access_token|otp|password)=)[^&]*/gi,
    '$1[REDACTED]'
  )
);

morgan.token(
  'message',
  (req: Request, res: Response) => res?.locals.errorMessage || ''
);

const getIpFormat = () =>
  config.environment === 'development' ? ':remote-addr - ' : '';
const successResponseFormat = `${getIpFormat()}:method :url :status - :response-time ms`;
const errorResponseFormat = `${getIpFormat()}:method :url :status - :response-time ms`;

const successHandler = morgan(successResponseFormat, {
  skip: (req: Request, res: Response) => res.statusCode >= 400,
  stream: { write: (message: string) => logger.info(message.trim()) },
});

const errorHandler = morgan(errorResponseFormat, {
  skip: (req: Request, res: Response) => res.statusCode < 400,
  stream: { write: (message: string) => errorLogger.error(message.trim()) },
});

export const Morgan = { errorHandler, successHandler };
