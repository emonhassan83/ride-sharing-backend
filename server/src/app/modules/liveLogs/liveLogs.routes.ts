import express from 'express';
import { LiveLogController } from './liveLogs.controller';

const router = express.Router();

// Temporarily public (no auth) by request. To restrict to admins again, add
// `auth(USER_ROLE.admin)` before each controller (EventSource and browser tabs
// cannot send an Authorization header, so a `?token=` fallback is also needed).
router.get('/stream', LiveLogController.stream);
router.get('/stats', LiveLogController.stats);

export const LiveLogRoutes = router;
