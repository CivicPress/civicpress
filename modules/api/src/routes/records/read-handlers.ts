import { Router, Request, Response } from 'express';
import { HttpError } from '../../utils/http-error.js';
import { param, query, validationResult } from 'express-validator';
import { optionalAuth } from '../../middleware/auth.js';
import { RecordsService } from '../../services/records-service.js';
import { userCan } from '@civicpress/core';
import { canSeeStatus } from '../../services/records-service/visibility.js';
import {
  sendSuccess,
  handleApiError,
  logApiRequest,
} from '../../utils/api-logger.js';
import { logger, handleRecordsValidationError } from './handlers-common.js';

export function registerReadRoutes(
  router: Router,
  recordsService: RecordsService
): void {
  // GET /api/records - List records (handles both public and authenticated access)
  // IMPORTANT: Only returns published records from records table (all records in this table are published)
  router.get(
    '/',
    [
      query('type').optional().isString().withMessage('Type must be a string'),
      query('limit')
        .optional()
        .isInt({ min: 1, max: 300 })
        .withMessage('Limit must be between 1 and 300'),
      query('page')
        .optional()
        .isInt({ min: 1 })
        .withMessage('Page must be a positive integer'),
      query('sort')
        .optional()
        // `isString().bail()` first — see routes/search.ts. A `sort` sent
        // twice was an anonymous 500.
        .isString()
        .withMessage('Sort must be a string')
        .bail()
        .isIn(['updated_desc', 'created_desc', 'title_asc', 'title_desc'])
        .withMessage(
          'Sort must be one of: updated_desc, created_desc, title_asc, title_desc'
        )
        .customSanitizer((value) => value?.toLowerCase()),
      query('public')
        .optional()
        // `isString().bail()` first, as for `sort`: sent twice it arrives as
        // an array, `isIn` passes that element by element, and the comparison
        // in the handler then does not match — a request that reads "public
        // only" answered with the unfiltered list. Any value but `true` is a
        // 400 for the same reason: nothing here may quietly mean "everything".
        .isString()
        .withMessage('Public must be a string')
        .bail()
        .isIn(['true'])
        .withMessage('Public, when given, must be: true'),
    ],
    optionalAuth(recordsService.getCivicPress()),
    async (req: Request, res: Response) => {
      const isAuthenticated = req.user !== undefined;
      const operation = isAuthenticated
        ? 'list_records_authenticated'
        : 'list_records_public';

      logApiRequest(req, { operation });

      try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
          return handleRecordsValidationError(
            'list_records',
            errors.array(),
            req,
            res
          );
        }

        const { type, limit, page, sort } = req.query;

        // `public=true` asks for the list an anonymous reader gets, whoever is
        // asking. The home page's "Latest Public Records" sent no such thing,
        // so a clerk — who holds `records:view_unpublished` — was shown drafts
        // under that heading. Listing as no user is how the service is told to
        // apply the public-status gate, so which statuses are public stays
        // decided there, from configuration, and not by a list of status names
        // kept in a client.
        const listAs = req.query.public === 'true' ? undefined : req.user;

        // Validate relevance sort is not used on records endpoint
        if (sort === 'relevance') {
          throw new HttpError(
            400,
            'Relevance sort not available for records listing',
            'INVALID_SORT_CONTEXT',
            {
              details: {
                reason: 'Relevance sort is only available for search endpoint',
              },
            }
          );
        }

        // Anonymous callers are gated to publicly-declared statuses inside
        // RecordsService.listRecords. This used to read "all records there are
        // published by table location, no status filtering needed" — that was
        // never enforced anywhere, and a row inserted in any status was served
        // to the public.
        // NOTE: `status` is deliberately not read from the query here; the
        // service decides the visible set.

        // Parse pagination parameters
        const pageSize = limit ? parseInt(limit as string) : 50;
        const currentPage = page ? parseInt(page as string) : 1;

        logger.info(
          `Listing records (${isAuthenticated ? 'authenticated' : 'public'})`,
          {
            type,
            pageSize,
            currentPage,
            requestId: req.requestId,
            userId: req.user?.id,
            userRole: req.user?.role,
            isAuthenticated,
          }
        );

        const result = await recordsService.listRecords(
          {
            type: type as string,
            // No status filter here: RecordsService applies the public-status
            // gate for anonymous callers and leaves authenticated ones alone.
            limit: pageSize,
            page: currentPage,
            sort: (sort as string) || 'created_desc', // Default to created_desc
          },
          listAs
        );

        logger.info(
          `Records listed successfully (${isAuthenticated ? 'authenticated' : 'public'})`,
          {
            totalRecords: result.records?.length || 0,
            totalCount: result.totalCount,
            currentPage: result.currentPage,
            totalPages: result.totalPages,
            requestId: req.requestId,
            userId: req.user?.id,
            userRole: req.user?.role,
            isAuthenticated,
          }
        );

        sendSuccess(
          {
            ...result,
            sort: result.sort || 'created_desc',
          },
          req,
          res,
          {
            operation,
            meta: {
              sort: result.sort || 'created_desc',
            },
          }
        );
      } catch (error) {
        handleApiError(operation, error, req, res, 'Failed to list records');
      }
    }
  );

  // GET /api/records/summary - Aggregate counts
  //
  // optionalAuth is required, not optional: without it `req.user` is never
  // populated, so an authenticated caller would be gated as anonymous and see
  // only public counts. (The same omission on /geography/:id/linked-records is
  // what left that endpoint ungated entirely.)
  router.get(
    '/summary',
    optionalAuth(recordsService.getCivicPress()),
    async (req: Request, res: Response) => {
      const isAuthenticated = req.user !== undefined;
      const operation = isAuthenticated
        ? 'records_summary_authenticated'
        : 'records_summary_public';

      logApiRequest(req, { operation });

      try {
        const { type } = req.query;

        logger.info(
          `Fetching record summary (${isAuthenticated ? 'authenticated' : 'public'})`,
          {
            type,
            requestId: req.requestId,
            userId: req.user?.id,
            userRole: req.user?.role,
            isAuthenticated,
          }
        );

        const summary = await recordsService.getRecordSummary(
          {
            type: type as string,
          },
          req.user
        );

        sendSuccess(summary, req, res, { operation });
      } catch (error) {
        handleApiError(
          operation,
          error,
          req,
          res,
          'Failed to get record summary'
        );
      }
    }
  );

  // GET /api/records/:id/frontmatter - Get frontmatter YAML for a record (handles both public and authenticated access)
  // NOTE: This must come BEFORE /:id route to avoid matching "frontmatter" as an ID
  router.get(
    '/:id/frontmatter',
    param('id').isString().notEmpty(),
    optionalAuth(recordsService.getCivicPress()),
    async (req: Request, res: Response) => {
      const isAuthenticated = req.user !== undefined;
      const operation = isAuthenticated
        ? 'get_frontmatter_authenticated'
        : 'get_frontmatter_public';

      logApiRequest(req, { operation });

      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return handleRecordsValidationError(
          'get_frontmatter',
          errors.array(),
          req,
          res
        );
      }

      try {
        const { id } = req.params;

        logger.info(
          `Getting frontmatter YAML for record ${id} (${isAuthenticated ? 'authenticated' : 'public'})`,
          {
            recordId: id,
            requestId: req.requestId,
            userId: req.user?.id,
            userRole: req.user?.role,
            isAuthenticated,
          }
        );

        const yaml = await recordsService.getFrontmatterYaml(id, req.user);

        if (!yaml) {
          throw new HttpError(404, 'Record not found', 'RECORD_NOT_FOUND');
        }

        logger.info(
          `Frontmatter YAML for record ${id} retrieved successfully (${isAuthenticated ? 'authenticated' : 'public'})`,
          {
            recordId: id,
            requestId: req.requestId,
            userId: req.user?.id,
            userRole: req.user?.role,
            isAuthenticated,
          }
        );

        // Return as plain text YAML (not JSON)
        res.setHeader('Content-Type', 'text/yaml; charset=utf-8');
        res.status(200).send(yaml);
      } catch (error) {
        handleApiError(
          operation,
          error,
          req,
          res,
          'Failed to get frontmatter YAML'
        );
      }
    }
  );

  // GET /api/records/:id - Get a specific record (handles both public and authenticated access)
  // Uses optional auth middleware - if user is authenticated, they can see drafts
  router.get(
    '/:id',
    param('id').isString().notEmpty(),
    // Optional auth - attach user if token is present, but don't require it
    optionalAuth(recordsService.getCivicPress()),
    async (req: Request, res: Response) => {
      const isAuthenticated = req.user !== undefined;
      const operation = isAuthenticated
        ? 'get_record_authenticated'
        : 'get_record_public';

      logApiRequest(req, { operation });

      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return handleRecordsValidationError(
          'get_record',
          errors.array(),
          req,
          res
        );
      }

      try {
        const { id } = req.params;
        const { edit } = req.query; // Check if this is for edit mode

        logger.info(
          `Getting record ${id} (${isAuthenticated ? 'authenticated' : 'public'}, edit: ${edit === 'true'})`,
          {
            recordId: id,
            requestId: req.requestId,
            userId: req.user?.id,
            userRole: req.user?.role,
            isAuthenticated,
            editMode: edit === 'true',
          }
        );

        // For edit mode: authenticated users with edit permission get draft if it exists
        // For view mode: always return published records from records table
        const user = req.user;
        let record;

        if (
          edit === 'true' &&
          user &&
          typeof user === 'object' &&
          user.role &&
          user.username
        ) {
          // Edit mode: check for draft first, then fall back to published
          record = await recordsService.getDraftOrRecord(id, user);
        } else {
          // View mode: always return published version
          record = await recordsService.getRecord(id);

          // Add isDraft flag for view mode (always false since we're returning published)
          if (record) {
            record.isDraft = false;
          }

          // Check if there's a draft for this published record (for badge display)
          // Only check if record was found
          if (
            record &&
            user &&
            typeof user === 'object' &&
            user.role &&
            user.username
          ) {
            try {
              const hasPermission = await userCan(user, 'records:edit', {
                action: 'edit',
              });
              if (hasPermission) {
                // Check if a draft exists for this record ID
                const draft = await recordsService.getDraftOrRecord(id, user);
                record.hasUnpublishedChanges = draft?.isDraft === true;
              } else {
                record.hasUnpublishedChanges = false;
              }
            } catch {
              // If permission check fails, assume no draft
              record.hasUnpublishedChanges = false;
            }
          }
          // If record is null (not found) or no valid user, hasUnpublishedChanges won't be set (which is fine for public users)
        }

        if (!record) {
          throw new HttpError(404, 'Record not found', 'RECORD_NOT_FOUND');
        }

        // PUBLISHED-ONLY GATE. The list path filters by status for callers
        // without `records:view_unpublished`; fetching by id has to agree, or
        // the gate is just an enumeration speed bump — before this, GET on a
        // draft's id returned 200 with the full body, and until 2026-09-30
        // any login at all was enough. 404 rather than 403: whether an
        // unpublished record exists at a given id is itself not public.
        if (!(await canSeeStatus(user, record.status, record.workflowState))) {
          throw new HttpError(404, 'Record not found', 'RECORD_NOT_FOUND');
        }

        logger.info(
          `Record ${id} retrieved successfully (${isAuthenticated ? 'authenticated' : 'public'})`,
          {
            recordId: id,
            recordType: record.type,
            recordStatus: record.status,
            requestId: req.requestId,
            userId: req.user?.id,
            userRole: req.user?.role,
            isAuthenticated,
          }
        );

        sendSuccess(record, req, res, { operation });
      } catch (error) {
        handleApiError(operation, error, req, res, 'Failed to get record');
      }
    }
  );

  // GET /api/records/:id/raw - Get raw file content for a record (including frontmatter)
  router.get(
    '/:id/raw',
    // optionalAuth populates req.user for a valid token — without it (the
    // sibling GET routes all have it) an authenticated editor was always
    // treated as public here and could not fetch their own draft's raw
    // content.
    optionalAuth(recordsService.getCivicPress()),
    param('id').isString().notEmpty(),
    async (req: Request, res: Response) => {
      const isAuthenticated = req.user !== undefined;
      const operation = isAuthenticated
        ? 'get_raw_record_authenticated'
        : 'get_raw_record_public';

      logApiRequest(req, { operation });

      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return handleRecordsValidationError(
          'get_raw_record',
          errors.array(),
          req,
          res
        );
      }

      try {
        const { id } = req.params;

        logger.info(
          `Getting raw record ${id} (${isAuthenticated ? 'authenticated' : 'public'})`,
          {
            recordId: id,
            requestId: req.requestId,
            userId: req.user?.id,
            userRole: req.user?.role,
            isAuthenticated,
          }
        );

        // For public users, only allow access to published records
        // For authenticated users with edit permission, allow access to drafts too
        const user = req.user;

        if (!user) {
          // Public users: verify the record is published before allowing access
          const publishedRecord = await recordsService.getRecord(id);
          if (!publishedRecord || publishedRecord.status !== 'published') {
            throw new HttpError(404, 'Record not found', 'RECORD_NOT_FOUND');
          }
        }
        // For authenticated users, getDraftOrRecord will handle draft vs published logic
        // But getRawRecord only works for published records (files exist)
        // So we'll check draft first for authenticated users, then fall back to raw
        let record;
        if (user) {
          // For authenticated users, check if it's a draft first
          const draftOrRecord = await recordsService.getDraftOrRecord(id, user);
          if (draftOrRecord?.isDraft) {
            // For drafts, construct raw content from draft data
            const frontmatterYaml = await recordsService.getFrontmatterYaml(
              id,
              user
            );
            const content =
              draftOrRecord.markdownBody || draftOrRecord.content || '';
            record = {
              id: draftOrRecord.id,
              title: draftOrRecord.title,
              type: draftOrRecord.type,
              status: draftOrRecord.status,
              content: frontmatterYaml
                ? `---\n${frontmatterYaml}\n---\n\n${content}`
                : content,
              metadata: draftOrRecord.metadata || {},
              path: draftOrRecord.path,
              created: draftOrRecord.created_at,
              author: draftOrRecord.author || draftOrRecord.created_by,
            };
          } else {
            // For published records, get raw file content
            record = await recordsService.getRawRecord(id);
          }
        } else {
          // Public users: only get published records via getRawRecord
          record = await recordsService.getRawRecord(id);
        }

        if (!record) {
          throw new HttpError(404, 'Record not found', 'RECORD_NOT_FOUND');
        }

        logger.info(
          `Raw record ${id} retrieved successfully (${isAuthenticated ? 'authenticated' : 'public'})`,
          {
            recordId: id,
            recordType: record.type,
            recordStatus: record.status,
            requestId: req.requestId,
            userId: req.user?.id,
            userRole: req.user?.role,
            isAuthenticated,
          }
        );

        sendSuccess(record, req, res, { operation });
      } catch (error) {
        handleApiError(operation, error, req, res, 'Failed to get raw record');
      }
    }
  );
}
