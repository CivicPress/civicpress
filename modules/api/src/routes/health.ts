import { Router, Request, Response } from 'express';
import { Logger } from '@civicpress/core';
import { HttpError } from '../utils/http-error.js';
import type { HealthMonitor } from '../health-monitor.js';
import {
  sendSuccess,
  handleApiError,
  logApiRequest,
} from '../utils/api-logger.js';

const logger = new Logger();

/**
 * The health router. `getMonitor` supplies the dependency checks behind
 * `/health/detailed` (database writability, free disk, worker heartbeats);
 * without one the detailed report carries the process facts only, as before.
 */
export function createHealthRouter(
  getMonitor: () => HealthMonitor | null | undefined = () => null
): Router {
  const healthRouter = Router();

  // GET /health - Health check endpoint
  healthRouter.get('/', (req: Request, res: Response) => {
    logApiRequest(req, { endpoint: 'health' });

    try {
      logger.info('Health check requested', {
        requestId: req.requestId,
        timestamp: new Date().toISOString(),
      });

      const healthStatus = {
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        memory: process.memoryUsage(),
        environment: process.env.NODE_ENV || 'development',
      };

      sendSuccess(healthStatus, req, res, { operation: 'Health Check' });
    } catch (error) {
      handleApiError('Health Check', error, req, res, 'Health check failed');
    }
  });

  // GET /health/detailed - Detailed health check. 503 when degraded (a check
  // failed): database not writable, disk past the refuse watermark, or a
  // background worker that stopped completing cycles.
  healthRouter.get('/detailed', async (req: Request, res: Response) => {
    logApiRequest(req, { endpoint: 'health-detailed' });

    try {
      logger.info('Detailed health check requested', {
        requestId: req.requestId,
      });

      const monitor = getMonitor();
      const report = monitor ? await monitor.check() : null;
      if (report && report.status !== 'healthy') {
        logger.warn('Health degraded', {
          operation: 'api:health:degraded',
          problems: report.problems,
        });
      }

      const detailedHealth = {
        status: report?.status ?? 'healthy',
        ...(report ? { checks: report.checks, problems: report.problems } : {}),
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        memory: process.memoryUsage(),
        environment: process.env.NODE_ENV || 'development',
        version: process.version,
        platform: process.platform,
        arch: process.arch,
        pid: process.pid,
      };

      // Degraded keeps the same envelope, so a dashboard can show which check
      // failed, with 503 for supervisors and load balancers.
      sendSuccess(detailedHealth, req, res, {
        operation: 'Detailed Health Check',
        ...(report && report.status !== 'healthy' ? { statusCode: 503 } : {}),
      });
    } catch (error) {
      handleApiError(
        'Detailed Health Check',
        error,
        req,
        res,
        'Detailed health check failed'
      );
    }
  });

  // POST /health/test-error - Test error logging
  healthRouter.post('/test-error', (req: Request, res: Response) => {
    logApiRequest(req, { endpoint: 'health-test-error' });

    try {
      logger.info('Error test requested', {
        requestId: req.requestId,
        body: req.body,
      });

      // Simulate different types of errors based on request body
      const { errorType = 'generic' } = req.body;

      switch (errorType) {
        case 'validation':
          throw new HttpError(400, 'Validation error test', 'VALIDATION_ERROR');
        case 'not_found':
          throw new HttpError(404, 'Not found error test', 'NOT_FOUND_ERROR');
        case 'server_error':
          throw new HttpError(500, 'Server error test', 'TEST_ERROR');
        default:
          throw new HttpError(500, 'Generic error test', 'TEST_ERROR');
      }
    } catch (error) {
      handleApiError('Error Test', error, req, res);
    }
  });

  return healthRouter;
}

/** The router with no dependency checks (process facts only). */
export const healthRouter = createHealthRouter();
