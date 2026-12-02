import { ErrorRequestHandler } from 'express';
import ApiError from '../errors/ApiError';
import handleDuplicateError from '../errors/handleDuplicateError';
import handleValidationError from '../errors/handleValidationError';
import handleZodError from '../errors/handleZodError';
import { errorLogger } from '../config/logger.config';
import { IErrorMessage } from '../types/errors.types';
import { config } from '../config/env.config';
import { translateText } from '../i18n/i18n';

const globalErrorHandler: ErrorRequestHandler = (error, req, res, next) => {
  // Log error
  config.environment === 'development'
    ? console.log('🚨 globalErrorHandler ~~ ', error)
    : errorLogger.error('🚨 globalErrorHandler ~~ ', error);

  let code = 500;
  let message = 'Something went wrong';
  let errorMessages: IErrorMessage[] = [];

  // Handle ZodError
  if (error.name === 'ZodError') {
    const simplifiedError = handleZodError(error);
    code = simplifiedError.code;
    message = `${simplifiedError.errorMessages
      .map(err => err.message)
      .join(', ')}`;
    errorMessages = simplifiedError.errorMessages;
  }
  // Handle ValidationError (e.g., Mongoose)
  else if (error.name === 'ValidationError') {
    const simplifiedError = handleValidationError(error);
    code = simplifiedError.code;
    message = `${simplifiedError.errorMessages
      .map(err => err.message)
      .join(', ')}`;
    errorMessages = simplifiedError.errorMessages;
  }
  // Handle DuplicateError (e.g., from database unique constraint violation)
  else if (error.name === 'DuplicateError') {
    const simplifiedError = handleDuplicateError(error);
    code = simplifiedError.code;
    message = `${simplifiedError.errorMessages
      .map(err => err.message)
      .join(', ')}`;
    errorMessages = simplifiedError.errorMessages;
  }
  // Malformed ObjectId in a path/query (Mongoose CastError): a client error, not a 500.
  else if (error.name === 'CastError' && error.kind === 'ObjectId') {
    code = 400;
    message = 'Invalid ID format';
    errorMessages = [{ path: String(error.path || ''), message }];
  }
  // Handle ApiError (custom error type)
  else if (error instanceof ApiError) {
    code = error.code;
    message = error.message || 'Something went wrong';
    errorMessages = error.message
      ? [
          {
            path: '',
            message: error.message,
          },
        ]
      : [];
  }
  // Handle other general errors
  else if (error instanceof Error) {
    message = error.message || 'Internal Server Error';
    errorMessages = error.message
      ? [
          {
            path: '',
            message: error.message,
          },
        ]
      : [];
  }

  // Picked up by the request logger for the live log stream (sanitized there).
  if (res?.locals) {
    res.locals.liveLogError = {
      name: error?.name,
      message: error?.message,
      details: errorMessages.slice(0, 10),
    };
  }

  const lang = res?.locals?.language || (req as any)?.language;
  const localizedErrors = errorMessages.map((err) => ({
    ...err,
    message: translateText(err.message, lang),
  }));

  // Format multiple error messages as a comma-separated list in the message field
  const formattedMessage =
    localizedErrors.length > 1
      ? localizedErrors.map((err) => err.message).join(', ')
      : translateText(message, lang);

  // Send response with statusCode, success, message, and error
  res.status(code).json({
    code,
    message: `${formattedMessage}`,
    error: localizedErrors, // Error details (path and message)
    stack: config.environment === 'development' ? error?.stack : undefined, // Stack trace in development mode
  });
};

export default globalErrorHandler;
