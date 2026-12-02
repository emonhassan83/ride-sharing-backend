import express from 'express';
import { LiveLogController } from './liveLogs.controller';

const router = express.Router();

// Temporarily public (no auth) by request. To restrict to admins again, add
// `auth(USER_ROLE.admin)` before each controller (EventSource and browser tabs
// cannot send an Authorization header, so a `?token=` fallback is also needed).
router.get('/stream', LiveLogController.stream);
router.get('/stats', LiveLogController.stats);
router.get('/errors', LiveLogController.errors);
// Must stay last: it would otherwise swallow /stream, /stats and /errors.
router.get('/:traceId', LiveLogController.byTraceId);

export const LiveLogRoutes = router;
