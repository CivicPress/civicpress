import { Router, Response } from 'express';
import { HttpError } from '../utils/http-error.js';
import { body, query, validationResult } from 'express-validator';
import { join } from 'path';
import { AuthenticatedRequest, requirePermission } from '../middleware/auth.js';
import { Logger } from '@civicpress/core';
import {
  sendSuccess,
  handleApiError,
  logApiRequest,
  handleValidationError,
} from '../utils/api-logger.js';
import { auditFor, actorOf } from '../utils/audit.js';
// Staff only (records:view_unpublished): records/index.yml lists every
// record file whatever its status or mark, so its search, status and stats
// are not public. Nothing public calls these routes.
import { VIEW_UNPUBLISHED } from '../services/records-service/visibility.js';

const logger = new Logger();

export function createIndexingRouter() {
  const router = Router();

  // POST /api/indexing/generate - Generate indexes
  router.post(
    '/generate',
    requirePermission('records:import'),
    body('modules').optional().isArray(),
    body('types').optional().isArray(),
    body('statuses').optional().isArray(),
    body('syncDatabase').optional().isBoolean(),
    body('conflictResolution')
      .optional()
      .isIn(['file-wins', 'database-wins', 'timestamp', 'manual']),
    async (req: AuthenticatedRequest, res: Response) => {
      logApiRequest(req, { operation: 'generate_indexes' });

      logger.debug('Generate indexes route called', {
        requestId: req.requestId,
        body: req.body,
      });

      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        logger.warn('Validation error in indexing generate', {
          errors: errors.array(),
          requestId: req.requestId,
        });
        return handleValidationError(
          'generate_indexes',
          errors.array(),
          req,
          res
        );
      }

      try {
        const {
          modules,
          types,
          statuses,
          syncDatabase = false,
          conflictResolution = 'file-wins',
        } = req.body;

        logger.info('Generating indexes', {
          modules,
          types,
          statuses,
          syncDatabase,
          conflictResolution,
          requestId: req.requestId,
        });

        const civicPress = req.civicPress;
        logger.debug('CivicPress instance check', {
          hasCivicPress: !!civicPress,
          requestId: req.requestId,
        });

        if (!civicPress) {
          logger.error('CivicPress instance not available', {
            requestId: req.requestId,
          });
          throw new HttpError(
            500,
            'CivicPress instance not available',
            'CIVICPRESS_NOT_AVAILABLE'
          );
        }

        const indexingService = civicPress.getIndexingService();
        logger.debug('IndexingService instance check', {
          hasIndexingService: !!indexingService,
          requestId: req.requestId,
        });

        if (!indexingService) {
          logger.error('Indexing service not available', {
            requestId: req.requestId,
          });
          throw new HttpError(
            500,
            'Indexing service not available',
            'INDEXING_SERVICE_NOT_AVAILABLE'
          );
        }

        const options = {
          modules,
          types,
          statuses,
          syncDatabase,
          conflictResolution,
        };

        logger.debug('Calling generateIndexes', {
          options,
          requestId: req.requestId,
        });

        const index = await indexingService.generateIndexes(options);
        await auditFor(req).log({
          source: 'api',
          actor: actorOf(req),
          action: 'indexing:generate',
          target: { type: 'system', name: 'index' },
          outcome: 'success',
          metadata: { records: index?.metadata?.totalRecords },
        });

        logger.info('Indexes generated successfully', {
          totalRecords: index.metadata.totalRecords,
          modules: index.metadata.modules,
          types: index.metadata.types,
          statuses: index.metadata.statuses,
          requestId: req.requestId,
        });

        sendSuccess(
          {
            index: {
              totalRecords: index.metadata.totalRecords,
              modules: index.metadata.modules,
              types: index.metadata.types,
              statuses: index.metadata.statuses,
              generated: index.metadata.generated,
            },
            syncDatabase,
            conflictResolution,
          },
          req,
          res,
          { operation: 'generate_indexes' }
        );
      } catch (error) {
        handleApiError(
          'generate_indexes',
          error,
          req,
          res,
          'Failed to generate indexes'
        );
      }
    }
  );

  // GET /api/indexing/status - Get indexing status
  router.get(
    '/status',
    requirePermission(VIEW_UNPUBLISHED),
    async (req: AuthenticatedRequest, res: Response) => {
      logApiRequest(req, { operation: 'get_index_status' });

      try {
        logger.info('Getting indexing status', {
          requestId: req.requestId,
        });

        const civicPress = req.civicPress;
        if (!civicPress) {
          throw new HttpError(
            500,
            'CivicPress instance not available',
            'CIVICPRESS_NOT_AVAILABLE'
          );
        }

        logger.debug('CivicPress instance available', {
          dataDir: civicPress.getDataDir(),
          requestId: req.requestId,
        });

        const indexingService = civicPress.getIndexingService();
        if (!indexingService) {
          throw new HttpError(
            500,
            'Indexing service not available',
            'INDEXING_SERVICE_NOT_AVAILABLE'
          );
        }

        // Load the current index
        const indexPath = join(civicPress.getDataDir(), 'records', 'index.yml');
        logger.debug('Loading index from path', {
          indexPath,
          requestId: req.requestId,
        });

        const index = indexingService.loadIndex(indexPath);

        if (!index) {
          logger.warn('No index found', {
            indexPath,
            requestId: req.requestId,
          });
          throw new HttpError(404, 'No index found', 'INDEX_NOT_FOUND');
        }

        logger.info('Index status retrieved successfully', {
          totalRecords: index.metadata.totalRecords,
          modules: index.metadata.modules,
          types: index.metadata.types,
          statuses: index.metadata.statuses,
          requestId: req.requestId,
        });

        sendSuccess(
          {
            status: {
              totalRecords: index.metadata.totalRecords,
              modules: index.metadata.modules,
              types: index.metadata.types,
              statuses: index.metadata.statuses,
              generated: index.metadata.generated,
              lastUpdated: index.metadata.generated,
            },
          },
          req,
          res,
          { operation: 'get_index_status' }
        );
      } catch (error) {
        handleApiError(
          'get_index_status',
          error,
          req,
          res,
          'Failed to get indexing status'
        );
      }
    }
  );

  // POST /api/indexing/sync - Sync records to database
  router.post(
    '/sync',
    requirePermission('records:import'),
    body('conflictResolution')
      .optional()
      .isIn(['file-wins', 'database-wins', 'timestamp', 'manual']),
    async (req: AuthenticatedRequest, res: Response) => {
      logApiRequest(req, { operation: 'sync_records' });

      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        logger.warn('Validation error in indexing sync', {
          errors: errors.array(),
          requestId: req.requestId,
        });
        return handleValidationError('sync_records', errors.array(), req, res);
      }

      try {
        const { conflictResolution = 'file-wins' } = req.body;

        logger.info('Starting database sync', {
          conflictResolution,
          requestId: req.requestId,
        });

        const civicPress = req.civicPress;
        if (!civicPress) {
          throw new HttpError(
            500,
            'CivicPress instance not available',
            'CIVICPRESS_NOT_AVAILABLE'
          );
        }

        const indexingService = civicPress.getIndexingService();
        if (!indexingService) {
          throw new HttpError(
            500,
            'Indexing service not available',
            'INDEXING_SERVICE_NOT_AVAILABLE'
          );
        }

        // Generate indexes with sync enabled
        const index = await indexingService.generateIndexes({
          syncDatabase: true,
          conflictResolution,
        });
        await auditFor(req).log({
          source: 'api',
          actor: actorOf(req),
          action: 'indexing:sync',
          target: { type: 'system', name: 'index' },
          outcome: 'success',
          metadata: { records: index?.metadata?.totalRecords },
        });

        logger.info('Database sync completed successfully', {
          totalRecords: index.metadata.totalRecords,
          conflictResolution,
          requestId: req.requestId,
        });

        sendSuccess(
          {
            message: 'Database sync completed',
            results: {
              totalRecords: index.metadata.totalRecords,
              conflictResolution,
              generated: index.metadata.generated,
            },
          },
          req,
          res,
          { operation: 'sync_records' }
        );
      } catch (error) {
        handleApiError(
          'sync_records',
          error,
          req,
          res,
          'Failed to sync records to database'
        );
      }
    }
  );

  // GET /api/indexing/search - Search within index
  router.get(
    '/search',
    requirePermission(VIEW_UNPUBLISHED),
    // This route had no validation. `q` sent twice arrived as an array and
    // threw at `.toLowerCase()`; `tags` sent twice threw at `.split(',')`.
    [
      // Optional HERE: a missing `q` is refused below, with the message
      // callers already know.
      query('q')
        .optional()
        .isString()
        .withMessage('Query parameter "q" must be a string')
        .bail()
        .isLength({ max: 512 })
        .withMessage('Query parameter "q" must be at most 512 characters'),
      ...['type', 'status', 'module', 'tags'].map((name) =>
        query(name)
          .optional()
          .isString()
          .withMessage(`${name} must be a string`)
          .bail()
          .isLength({ max: 512 })
          .withMessage(`${name} must be at most 512 characters`)
      ),
    ],
    async (req: AuthenticatedRequest, res: Response) => {
      logApiRequest(req, { operation: 'search_index' });

      try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
          return handleValidationError(
            'search_index',
            errors.array(),
            req,
            res
          );
        }

        const { q: query, type, status, module, tags } = req.query;

        if (!query) {
          logger.warn('Missing query parameter in search', {
            requestId: req.requestId,
          });
          throw new HttpError(400, 'Query parameter "q" is required');
        }

        logger.info('Searching index', {
          query,
          type,
          status,
          module,
          tags,
          requestId: req.requestId,
        });

        const civicPress = req.civicPress;
        if (!civicPress) {
          throw new HttpError(
            500,
            'CivicPress instance not available',
            'CIVICPRESS_NOT_AVAILABLE'
          );
        }

        const indexingService = civicPress.getIndexingService();
        if (!indexingService) {
          throw new HttpError(
            500,
            'Indexing service not available',
            'INDEXING_SERVICE_NOT_AVAILABLE'
          );
        }

        // Load the current index
        const indexPath = join(civicPress.getDataDir(), 'records', 'index.yml');
        logger.debug('Loading index for search', {
          indexPath,
          requestId: req.requestId,
        });

        const index = indexingService.loadIndex(indexPath);

        if (!index) {
          logger.warn('No index found for search', {
            indexPath,
            requestId: req.requestId,
          });
          throw new HttpError(404, 'No index found', 'INDEX_NOT_FOUND');
        }

        const searchOptions = {
          type: type as string,
          status: status as string,
          module: module as string,
          tags: tags ? (tags as string).split(',') : undefined,
        };

        const results = indexingService.searchIndex(
          index,
          query as string,
          searchOptions
        );

        logger.info('Search completed successfully', {
          query,
          totalResults: results.length,
          searchOptions,
          requestId: req.requestId,
        });

        sendSuccess(
          {
            results: {
              query,
              total: results.length,
              records: results.map((entry) => ({
                title: entry.title,
                type: entry.type,
                status: entry.status,
                file: entry.file,
                tags: entry.tags,
                authors: entry.authors,
                created: entry.created,
                updated: entry.updated,
              })),
            },
          },
          req,
          res,
          { operation: 'search_index' }
        );
      } catch (error) {
        handleApiError(
          'search_index',
          error,
          req,
          res,
          'Failed to search index'
        );
      }
    }
  );

  /**
   * GET /api/indexing/stats
   * Get indexing statistics
   */
  router.get(
    '/stats',
    requirePermission(VIEW_UNPUBLISHED),
    async (req: AuthenticatedRequest, res: Response) => {
      logApiRequest(req, { operation: 'get_indexing_stats' });

      try {
        const civicPress = req.civicPress;
        if (!civicPress) {
          throw new HttpError(
            500,
            'CivicPress instance not available',
            'CIVICPRESS_NOT_AVAILABLE'
          );
        }

        const indexingService = civicPress.getIndexingService();
        const stats = await indexingService.getIndexingStats();

        sendSuccess(
          {
            stats,
          },
          req,
          res,
          { operation: 'get_indexing_stats' }
        );
      } catch (error) {
        handleApiError('get_indexing_stats', error, req, res);
      }
    }
  );

  /**
   * GET /api/indexing/validate
   * Validate all indexes
   */
  router.get(
    '/validate',
    requirePermission('records:import'),
    async (req: AuthenticatedRequest, res: Response) => {
      logApiRequest(req, { operation: 'validate_indexes' });

      try {
        const civicPress = req.civicPress;
        if (!civicPress) {
          throw new HttpError(
            500,
            'CivicPress instance not available',
            'CIVICPRESS_NOT_AVAILABLE'
          );
        }

        const indexingService = civicPress.getIndexingService();
        const validation = await indexingService.validateIndexes();

        sendSuccess(
          {
            validation,
          },
          req,
          res,
          { operation: 'validate_indexes' }
        );
      } catch (error) {
        handleApiError('validate_indexes', error, req, res);
      }
    }
  );

  return router;
}
