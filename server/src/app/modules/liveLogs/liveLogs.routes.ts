import express from 'express';
import auth from '../../middlewares/auth';
import { USER_ROLE } from '../user/user.constant';
import { LiveLogController } from './liveLogs.controller';

const router = express.Router();

// Admin only. Clients send `Authorization: Bearer <token>`; the admin dashboard
// reads the SSE stream with fetch (not EventSource) so the token stays out of URLs.
router.get('/stream', auth(USER_ROLE.admin), LiveLogController.stream);
router.get('/stats', auth(USER_ROLE.admin), LiveLogController.stats);
router.get('/system', auth(USER_ROLE.admin), LiveLogController.system);
router.get('/system/history', auth(USER_ROLE.admin), LiveLogController.systemHistory);
router.get('/errors', auth(USER_ROLE.admin), LiveLogController.errors);
// Must stay last: it would otherwise swallow /stream, /stats, /system and /errors.
router.get('/:traceId', auth(USER_ROLE.admin), LiveLogController.byTraceId);

export const LiveLogRoutes = router;
