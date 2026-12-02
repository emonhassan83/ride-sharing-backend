import express, { NextFunction, Request, Response } from 'express';
import auth from '../../middlewares/auth';
import { USER_ROLE } from '../user/user.constant';
import { LiveLogController } from './liveLogs.controller';

const router = express.Router();

// A browser tab (and EventSource) cannot send an Authorization header, so these
// two internal routes also accept the admin access token as ?token=. The query
// string is never written to the live logs and is redacted from morgan output.
const tokenFromQuery = (req: Request, _res: Response, next: NextFunction) => {
  const token = req.query.token;
  if (!req.headers.authorization && typeof token === 'string' && token.length > 0) {
    req.headers.authorization = `Bearer ${token}`;
  }
  next();
};

const adminOnly = [tokenFromQuery, auth(USER_ROLE.admin)];

router.get('/stream', ...adminOnly, LiveLogController.stream);
router.get('/stats', ...adminOnly, LiveLogController.stats);

export const LiveLogRoutes = router;
