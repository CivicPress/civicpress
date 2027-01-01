/**
 * SessionController Unit Tests
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  SessionController,
  parseSourceFallbacks,
  SourceMissingError,
  cleanSourceOverride,
} from '../services/session-controller.js';
import type { Logger, RecordManager } from '@civicpress/core';
import type { DeviceManager } from '../services/device-manager.js';
import type { DeviceConnectionTracker } from '../services/device-connection-tracker.js';
import type { RoomManager } from '@civicpress/realtime';
import type { ProtocolHandler } from '../websocket/protocol.js';

describe('parseSourceFallbacks', () => {
  const ack = (source_fallbacks: unknown) => ({
    config_applied: { source_fallbacks },
  });

  it('reads what the device reported', () => {
    expect(
      parseSourceFallbacks(
        ack([{ kind: 'video', configured: 'cam1', using: 'cam0' }])
      )
    ).toEqual([{ kind: 'video', configured: 'cam1', using: 'cam0' }]);
  });

  it('keeps an entry whose replacement is not named', () => {
    expect(
      parseSourceFallbacks(ack([{ kind: 'audio', configured: 'usb_mic' }]))
    ).toEqual([{ kind: 'audio', configured: 'usb_mic', using: null }]);
  });

  it('drops anything malformed and never throws', () => {
    expect(parseSourceFallbacks(undefined)).toEqual([]);
    expect(parseSourceFallbacks({})).toEqual([]);
    expect(parseSourceFallbacks(ack('usb_mic'))).toEqual([]);
    expect(
      parseSourceFallbacks(
        ack([
          null,
          { kind: 'smell', configured: 'x' },
          { kind: 'audio' },
          { kind: 'audio', configured: '' },
        ])
      )
    ).toEqual([]);
  });
});

describe('SessionController', () => {
  let sessionController: SessionController;
  let mockDeviceManager: any;
  let mockConnectionTracker: any;
  let mockRoomManager: any;
  let mockProtocol: any;
  let mockRecordManager: any;
  let mockLogger: Logger;

  beforeEach(() => {
    mockDeviceManager = {
      getDevice: vi.fn(),
    };

    mockConnectionTracker = {
      isConnected: vi.fn(),
      getConnectionState: vi.fn(),
      updateDeviceState: vi.fn(),
    };

    mockRoomManager = {
      getRoom: vi.fn(),
    };

    mockProtocol = {
      createCommand: vi.fn(),
    };

    mockRecordManager = {
      getRecord: vi.fn(),
      createRecordWithId: vi.fn(async (id: string) => ({ id })),
      // Emulates RecordManager.mergeCapture (FA-BB-002 E): field merge onto the
      // record's current capture + precondition gate, minus the DB lock.
      mergeCapture: vi.fn(
        async (id: string, patch: any, _user: any, options: any = {}) => {
          const rec = await mockRecordManager.getRecord(id);
          if (!rec) throw new Error(`Record not found: ${id}`);
          const existing = rec.metadata?.capture ?? {};
          if (options.precondition && !options.precondition(existing)) {
            return null;
          }
          return { ...existing, ...patch };
        }
      ),
    };

    mockLogger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as any;

    // Mock database (includes getDraft for draft record resolution)
    const mockDb = {
      getAdapter: vi.fn().mockReturnValue({
        execute: vi.fn(),
        query: vi.fn(),
      }),
      getDraft: vi.fn().mockResolvedValue(null),
      deleteDraft: vi.fn().mockResolvedValue(undefined),
    };

    // Mock session model
    const mockSessionModel = {
      create: vi.fn(),
      getById: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      getByCivicPressSessionId: vi.fn(),
      list: vi.fn().mockResolvedValue([]),
    };

    // Mock device event model
    const mockDeviceEventModel = {
      create: vi.fn(),
    };

    sessionController = new SessionController(
      mockDeviceManager,
      mockConnectionTracker,
      mockRoomManager,
      mockProtocol,
      mockRecordManager,
      mockDb as any,
      mockLogger
    );

    // Inject mocks
    (sessionController as any).sessionModel = mockSessionModel;
    (sessionController as any).deviceEventModel = mockDeviceEventModel;
  });

  describe('startSession', () => {
    it('should start a recording session', async () => {
      const deviceId = 'device-id';
      const civicpressSessionId = 'session-id';
      const request = {
        deviceId,
        civicpressSessionId,
        metadata: {},
      };

      mockDeviceManager.getDevice.mockResolvedValue({
        id: deviceId,
        status: 'active',
      });

      mockConnectionTracker.isConnected.mockReturnValue(true);
      mockConnectionTracker.getConnectionState.mockReturnValue({
        state: { status: 'idle' },
      });

      mockRecordManager.getRecord.mockResolvedValue({
        id: civicpressSessionId,
        type: 'session',
      });

      const mockRoom = {
        broadcast: vi.fn(),
      };
      mockRoomManager.getRoom.mockReturnValue(mockRoom);

      const mockSessionModel = (sessionController as any).sessionModel;
      const sessionId = 'broadcast-session-id';
      mockSessionModel.create.mockResolvedValue({
        id: sessionId,
        deviceId,
        civicpressSessionId,
        status: 'pending',
      });

      mockSessionModel.update.mockResolvedValue({
        id: sessionId,
        deviceId,
        civicpressSessionId,
        status: 'recording',
        startedAt: new Date(),
      });

      // Mock getById for the update call
      mockSessionModel.getById.mockResolvedValue({
        id: sessionId,
        deviceId,
        civicpressSessionId,
        status: 'pending',
      });

      const result = await sessionController.startSession(request);

      expect(result).toBeDefined();
      expect(result.status).toBe('recording');
      expect(mockProtocol.createCommand).toHaveBeenCalledWith(
        'start_session',
        expect.objectContaining({
          sessionId: 'broadcast-session-id',
          civicpressSessionId,
        })
      );
      expect(mockRoom.broadcast).toHaveBeenCalled();
    });

    it('fails the session (never "recording") when the device does not ack start_session (FA-BB-008)', async () => {
      const deviceId = 'device-id';
      const civicpressSessionId = 'session-id';
      const sessionId = 'broadcast-session-id';

      mockDeviceManager.getDevice.mockResolvedValue({
        id: deviceId,
        status: 'active',
      });
      mockConnectionTracker.isConnected.mockReturnValue(true);
      mockConnectionTracker.getConnectionState.mockReturnValue({
        state: { status: 'idle' },
      });
      mockRecordManager.getRecord.mockResolvedValue({
        id: civicpressSessionId,
        type: 'session',
      });

      const mockSessionModel = (sessionController as any).sessionModel;
      mockSessionModel.create.mockResolvedValue({
        id: sessionId,
        deviceId,
        civicpressSessionId,
        status: 'pending',
      });
      mockSessionModel.update.mockResolvedValue({
        id: sessionId,
        deviceId,
        civicpressSessionId,
        status: 'failed',
      });

      // executeCommand RESOLVES with { success: false } on disconnect/timeout/nack
      // — it does NOT throw. The FSM must fail closed, not advance to 'recording'.
      const executeCommand = vi
        .fn()
        .mockResolvedValue({ success: false, error: 'device disconnected' });
      (sessionController as any).deviceCommandService = { executeCommand };

      await expect(
        sessionController.startSession({
          deviceId,
          civicpressSessionId,
          metadata: {},
        })
      ).rejects.toThrow('device disconnected');

      expect(executeCommand).toHaveBeenCalled();
      // The row is flipped to 'failed' and NEVER to 'recording'.
      expect(mockSessionModel.update).toHaveBeenCalledWith(
        sessionId,
        expect.objectContaining({ status: 'failed' })
      );
      expect(mockSessionModel.update).not.toHaveBeenCalledWith(
        sessionId,
        expect.objectContaining({ status: 'recording' })
      );
    });

    it('should throw error if device not found', async () => {
      mockDeviceManager.getDevice.mockResolvedValue(null);

      await expect(
        sessionController.startSession({
          deviceId: 'unknown',
          civicpressSessionId: 'session-id',
        })
      ).rejects.toThrow('Device not found');
    });

    it('should throw error if device not active', async () => {
      mockDeviceManager.getDevice.mockResolvedValue({
        id: 'device-id',
        status: 'suspended',
      });

      await expect(
        sessionController.startSession({
          deviceId: 'device-id',
          civicpressSessionId: 'session-id',
        })
      ).rejects.toThrow('not active');
    });

    it('should throw error if device not connected', async () => {
      mockDeviceManager.getDevice.mockResolvedValue({
        id: 'device-id',
        status: 'active',
      });

      mockConnectionTracker.isConnected.mockReturnValue(false);

      await expect(
        sessionController.startSession({
          deviceId: 'device-id',
          civicpressSessionId: 'session-id',
        })
      ).rejects.toThrow('not connected');
    });

    it('should throw error if device already recording', async () => {
      mockDeviceManager.getDevice.mockResolvedValue({
        id: 'device-id',
        status: 'active',
      });

      mockConnectionTracker.isConnected.mockReturnValue(true);
      mockConnectionTracker.getConnectionState.mockReturnValue({
        state: { status: 'recording', activeSessionId: 'existing-session' },
      });

      await expect(
        sessionController.startSession({
          deviceId: 'device-id',
          civicpressSessionId: 'session-id',
        })
      ).rejects.toThrow('already recording');
    });

    it('should accept session record that exists only as draft', async () => {
      const deviceId = 'device-id';
      const civicpressSessionId = 'record-123';
      const request = {
        deviceId,
        civicpressSessionId,
        metadata: {},
      };

      mockDeviceManager.getDevice.mockResolvedValue({
        id: deviceId,
        status: 'active',
      });
      mockConnectionTracker.isConnected.mockReturnValue(true);
      mockConnectionTracker.getConnectionState.mockReturnValue({
        state: { status: 'idle' },
      });

      // Published record not found; draft exists
      mockRecordManager.getRecord.mockResolvedValue(null);
      const mockDb = (sessionController as any).db;
      mockDb.getDraft.mockResolvedValue({
        id: civicpressSessionId,
        type: 'session',
      });

      const mockRoom = { broadcast: vi.fn() };
      mockRoomManager.getRoom.mockReturnValue(mockRoom);

      const mockSessionModel = (sessionController as any).sessionModel;
      mockSessionModel.create.mockResolvedValue({
        id: 'broadcast-session-id',
        deviceId,
        civicpressSessionId,
        status: 'pending',
      });
      mockSessionModel.update.mockResolvedValue({
        id: 'broadcast-session-id',
        deviceId,
        civicpressSessionId,
        status: 'recording',
      });

      const result = await sessionController.startSession(request);

      expect(mockRecordManager.getRecord).toHaveBeenCalledWith(
        civicpressSessionId
      );
      expect(mockDb.getDraft).toHaveBeenCalledWith(civicpressSessionId);
      expect(result.civicpressSessionId).toBe(civicpressSessionId);
    });
  });

  // S1 (UI test 2026-12-28): recording into a session record that already
  // exists — the agenda the clerk wrote first — instead of a new one.
  describe('startSession — into an existing session record (S1)', () => {
    const agendaDraft = {
      id: 'record-agenda',
      title: 'Council, 12 January',
      type: 'session',
      status: 'draft',
      workflow_state: 'draft',
      markdown_body: '# Agenda\n\n1. Opening\n2. Budget',
      metadata: JSON.stringify({ location: 'Council room', authorId: 7 }),
      geography: null,
      attached_files: null,
      linked_records: JSON.stringify([
        { id: 'meeting-1', type: 'meeting', description: 'Meeting' },
      ]),
      linked_geography_files: null,
      author: 'test-clerk',
      created_by: '7',
      created_at: '2026-12-28T10:00:00.000Z',
    };

    let db: any;
    let sm: any;
    beforeEach(() => {
      db = (sessionController as any).db;
      db.deleteDraft = vi.fn().mockResolvedValue(undefined);
      sm = (sessionController as any).sessionModel;
      mockRecordManager.createRecordWithId = vi
        .fn()
        .mockResolvedValue({ id: agendaDraft.id });
      mockDeviceManager.getDevice.mockResolvedValue({
        id: 'device-id',
        status: 'active',
      });
      mockConnectionTracker.isConnected.mockReturnValue(true);
      mockConnectionTracker.getConnectionState.mockReturnValue({
        state: { status: 'idle' },
      });
      mockRoomManager.getRoom.mockReturnValue({ broadcast: vi.fn() });
      sm.create.mockImplementation(async (s: any) => s);
      sm.update.mockImplementation(async (id: string, patch: any) => ({
        id,
        civicpressSessionId: agendaDraft.id,
        ...patch,
      }));
    });

    it('moves a draft-only agenda into the records table so the recording can land on it', async () => {
      mockRecordManager.getRecord.mockResolvedValue(null);
      db.getDraft.mockResolvedValue(agendaDraft);

      await sessionController.startSession({
        deviceId: 'device-id',
        civicpressSessionId: agendaDraft.id,
        metadata: {},
      });

      // linkFileToSession, applySessionManifest, the redaction worker and the
      // transcription worker all read the `records` table: a record that
      // exists only in record_drafts never received its video.
      expect(mockRecordManager.createRecordWithId).toHaveBeenCalledWith(
        agendaDraft.id,
        expect.objectContaining({
          title: agendaDraft.title,
          type: 'session',
          status: 'draft',
          content: agendaDraft.markdown_body,
          metadata: expect.objectContaining({ location: 'Council room' }),
          linkedRecords: [
            { id: 'meeting-1', type: 'meeting', description: 'Meeting' },
          ],
          createdAt: agendaDraft.created_at,
        }),
        expect.objectContaining({ username: 'test-clerk' })
      );
      // The draft row goes: publishing it later would replace the record's
      // metadata with the draft's, which has no capture.
      expect(db.deleteDraft).toHaveBeenCalledWith(agendaDraft.id);
      // Named in the sessions list like a quick-start session.
      expect(sm.create).toHaveBeenCalledWith(
        expect.objectContaining({
          civicpressSessionId: agendaDraft.id,
          metadata: expect.objectContaining({ title: agendaDraft.title }),
        })
      );
    });

    it('does not touch the draft when the device cannot record', async () => {
      mockRecordManager.getRecord.mockResolvedValue(null);
      db.getDraft.mockResolvedValue(agendaDraft);
      mockConnectionTracker.isConnected.mockReturnValue(false);

      await expect(
        sessionController.startSession({
          deviceId: 'device-id',
          civicpressSessionId: agendaDraft.id,
          metadata: {},
        })
      ).rejects.toThrow('not connected');
      expect(mockRecordManager.createRecordWithId).not.toHaveBeenCalled();
      expect(db.deleteDraft).not.toHaveBeenCalled();
    });

    it('leaves a record that is already in the records table where it is', async () => {
      mockRecordManager.getRecord.mockResolvedValue({
        id: 'record-1',
        type: 'session',
        status: 'published',
        title: 'Published agenda',
      });

      await sessionController.startSession({
        deviceId: 'device-id',
        civicpressSessionId: 'record-1',
        metadata: {},
      });

      expect(mockRecordManager.createRecordWithId).not.toHaveBeenCalled();
      expect(db.deleteDraft).not.toHaveBeenCalled();
      expect(sm.create).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ title: 'Published agenda' }),
        })
      );
    });

    it.each(['pending', 'recording', 'stopping'])(
      'refuses a record that is already being recorded (%s)',
      async (status) => {
        mockRecordManager.getRecord.mockResolvedValue({
          id: 'record-1',
          type: 'session',
          status: 'draft',
        });
        sm.list.mockResolvedValue([
          { id: 'other', civicpressSessionId: 'record-1', status },
        ]);

        await expect(
          sessionController.startSession({
            deviceId: 'device-id',
            civicpressSessionId: 'record-1',
            metadata: {},
          })
        ).rejects.toThrow('already being recorded');
        expect(sm.list).toHaveBeenCalledWith({
          civicpressSessionId: 'record-1',
        });
        expect(sm.create).not.toHaveBeenCalled();
      }
    );

    it('accepts a record whose earlier sessions are over', async () => {
      mockRecordManager.getRecord.mockResolvedValue({
        id: 'record-1',
        type: 'session',
        status: 'draft',
      });
      sm.list.mockResolvedValue([
        { id: 'a', civicpressSessionId: 'record-1', status: 'failed' },
      ]);

      await sessionController.startSession({
        deviceId: 'device-id',
        civicpressSessionId: 'record-1',
        metadata: {},
      });
      expect(sm.create).toHaveBeenCalled();
    });

    it.each(['archived', 'expired', 'rejected'])(
      'refuses a record whose status is final (%s)',
      async (status) => {
        mockRecordManager.getRecord.mockResolvedValue({
          id: 'record-1',
          type: 'session',
          status,
        });

        await expect(
          sessionController.startSession({
            deviceId: 'device-id',
            civicpressSessionId: 'record-1',
            metadata: {},
          })
        ).rejects.toThrow('cannot be recorded');
        expect(sm.create).not.toHaveBeenCalled();
      }
    );

    it('refuses a record that already has a recording when asked to', async () => {
      mockRecordManager.getRecord.mockResolvedValue({
        id: 'record-1',
        type: 'session',
        status: 'draft',
        metadata: { capture: { av_file: 'raw-1' } },
      });

      await expect(
        sessionController.startSession(
          {
            deviceId: 'device-id',
            civicpressSessionId: 'record-1',
            metadata: {},
          },
          { refuseIfRecorded: true }
        )
      ).rejects.toThrow('already has a recording');
      expect(sm.create).not.toHaveBeenCalled();
    });

    it('still lets the workflow callers record a session again', async () => {
      mockRecordManager.getRecord.mockResolvedValue({
        id: 'record-1',
        type: 'session',
        status: 'draft',
        metadata: { capture: { av_file: 'raw-1' } },
      });

      await sessionController.startSession({
        deviceId: 'device-id',
        civicpressSessionId: 'record-1',
        metadata: {},
      });
      expect(sm.create).toHaveBeenCalled();
    });

    // The editor stores who wrote a draft in created_by (the user id) and
    // author (the username), never in metadata.authorId. The record keeps
    // that person as its author, with their own role, name and email.
    it('keeps the draft creator as the record author', async () => {
      mockRecordManager.getRecord.mockResolvedValue(null);
      db.getDraft.mockResolvedValue({
        ...agendaDraft,
        metadata: JSON.stringify({ location: 'Council room' }),
        author: 'agnes',
        created_by: '12',
      });
      db.getUserById = vi.fn(async (id: number) =>
        id === 12
          ? {
              id: 12,
              username: 'agnes',
              role: 'editor',
              name: 'Agnes Roy',
              email: 'agnes@example.org',
            }
          : null
      );

      await sessionController.startSession({
        deviceId: 'device-id',
        civicpressSessionId: agendaDraft.id,
        metadata: {},
      });

      expect(db.getUserById).toHaveBeenCalledWith(12);
      const [, , author] = mockRecordManager.createRecordWithId.mock.calls[0];
      expect(author).toMatchObject({
        id: 12,
        username: 'agnes',
        role: 'editor',
        name: 'Agnes Roy',
        email: 'agnes@example.org',
      });
    });

    it('makes up no author id or role when the creator account is gone', async () => {
      mockRecordManager.getRecord.mockResolvedValue(null);
      db.getDraft.mockResolvedValue({
        ...agendaDraft,
        metadata: JSON.stringify({}),
        author: 'former-clerk',
        created_by: '99',
      });
      db.getUserById = vi.fn().mockResolvedValue(null);
      db.getUserByUsername = vi.fn().mockResolvedValue(null);

      await sessionController.startSession({
        deviceId: 'device-id',
        civicpressSessionId: agendaDraft.id,
        metadata: {},
      });

      const [, request, author] =
        mockRecordManager.createRecordWithId.mock.calls[0];
      expect(author.username).toBe('former-clerk');
      // createRecordWithId writes authorId only for a truthy id, and takes
      // request.authors over one built from the user's role.
      expect(author.id).toBeFalsy();
      expect(request.authors).toEqual([
        { name: 'former-clerk', username: 'former-clerk' },
      ]);
    });

    // Two clicks, or two operators, at the same moment: both used to pass the
    // in-flight check; the second then failed on the duplicate record id and
    // the route answered 500.
    it('refuses a second start on the same record while the first is under way', async () => {
      mockRecordManager.getRecord.mockResolvedValue(null);
      db.getDraft.mockResolvedValue(agendaDraft);
      let release: () => void = () => {};
      mockRecordManager.createRecordWithId = vi.fn(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ id: agendaDraft.id });
          })
      );
      const req = {
        deviceId: 'device-id',
        civicpressSessionId: agendaDraft.id,
        metadata: {},
      };

      const first = sessionController.startSession(req);
      await vi.waitFor(() =>
        expect(mockRecordManager.createRecordWithId).toHaveBeenCalled()
      );
      await expect(sessionController.startSession(req)).rejects.toThrow(
        'already being recorded'
      );
      release();
      await first;

      expect(mockRecordManager.createRecordWithId).toHaveBeenCalledTimes(1);
      expect(sm.create).toHaveBeenCalledTimes(1);
    });

    it('lets the record be started again once a start has failed', async () => {
      mockRecordManager.getRecord.mockResolvedValue({
        id: 'record-1',
        type: 'session',
        status: 'draft',
      });
      sm.create.mockRejectedValueOnce(new Error('disk full'));
      const req = {
        deviceId: 'device-id',
        civicpressSessionId: 'record-1',
        metadata: {},
      };

      await expect(sessionController.startSession(req)).rejects.toThrow(
        'disk full'
      );
      await sessionController.startSession(req);
      expect(sm.create).toHaveBeenCalledTimes(2);
    });
  });

  // FA-BB-008: when a DeviceCommandService is wired (production), start_session
  // is ack-gated — the session only reaches 'recording' after the device
  // confirms, and a delivery failure leaves the session 'failed', not a phantom
  // 'recording'.
  describe('startSession — ack-gated (FA-BB-008)', () => {
    const buildController = (executeCommand: any) => {
      const controller = new SessionController(
        mockDeviceManager,
        mockConnectionTracker,
        mockRoomManager,
        mockProtocol,
        mockRecordManager,
        (sessionController as any).db,
        mockLogger,
        { executeCommand } as any
      );
      (controller as any).sessionModel = (
        sessionController as any
      ).sessionModel;
      (controller as any).deviceEventModel = (
        sessionController as any
      ).deviceEventModel;
      return controller;
    };

    const primeHappyDevice = () => {
      mockDeviceManager.getDevice.mockResolvedValue({
        id: 'device-id',
        status: 'active',
      });
      mockConnectionTracker.isConnected.mockReturnValue(true);
      mockConnectionTracker.getConnectionState.mockReturnValue({
        state: { status: 'idle' },
      });
      mockRecordManager.getRecord.mockResolvedValue({
        id: 'session-id',
        type: 'session',
      });
      const sm = (sessionController as any).sessionModel;
      sm.create.mockResolvedValue({
        id: 'bsid',
        deviceId: 'device-id',
        civicpressSessionId: 'session-id',
        status: 'pending',
      });
      sm.update.mockImplementation(async (_id: string, patch: any) => ({
        id: 'bsid',
        deviceId: 'device-id',
        civicpressSessionId: 'session-id',
        ...patch,
      }));
    };

    it('reaches recording only after the device acks', async () => {
      const executeCommand = vi.fn().mockResolvedValue({ success: true });
      const controller = buildController(executeCommand);
      primeHappyDevice();

      const result = await controller.startSession({
        deviceId: 'device-id',
        civicpressSessionId: 'session-id',
        metadata: {},
      });

      expect(executeCommand).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'start_session' })
      );
      expect(result.status).toBe('recording');
      // No title known: none is sent.
      expect(executeCommand.mock.calls[0][0].payload).not.toHaveProperty(
        'title'
      );
    });

    it("tells the device the session's own title", async () => {
      const executeCommand = vi.fn().mockResolvedValue({ success: true });
      const controller = buildController(executeCommand);
      primeHappyDevice();
      mockRecordManager.getRecord.mockResolvedValue({
        id: 'session-id',
        type: 'session',
        title: 'Regular Council Meeting',
      });
      const sm = (sessionController as any).sessionModel;
      sm.create.mockImplementation(async (s: any) => ({ ...s, id: 'bsid' }));

      await controller.startSession({
        deviceId: 'device-id',
        civicpressSessionId: 'session-id',
      });

      expect(executeCommand.mock.calls[0][0].payload.title).toBe(
        'Regular Council Meeting'
      );
    });

    it('records it when the device says it is using another input than configured', async () => {
      const executeCommand = vi.fn().mockResolvedValue({
        success: true,
        ack: {
          payload: {
            status: 'started',
            config_applied: {
              audio_source: 'hdmi_audio',
              source_fallbacks: [
                { kind: 'audio', configured: 'usb_mic', using: 'hdmi_audio' },
              ],
            },
          },
        },
      });
      const controller = buildController(executeCommand);
      primeHappyDevice();
      const events = (sessionController as any).deviceEventModel;
      events.create.mockClear();

      const result = await controller.startSession({
        deviceId: 'device-id',
        civicpressSessionId: 'session-id',
        metadata: {},
      });

      // Firmware from before 2026-12-31 still records from another input.
      expect(result.status).toBe('recording');
      expect(result.metadata.sourceFallbacks).toEqual([
        { kind: 'audio', configured: 'usb_mic', using: 'hdmi_audio' },
      ]);
      expect(events.create).toHaveBeenCalledWith(
        expect.objectContaining({ eventType: 'session.source_fallback' })
      );
    });

    it('a refusal for a missing input throws SourceMissingError with the details', async () => {
      const details = {
        missing: [{ kind: 'video', role: null, configured: 'razer_kiyo_pro' }],
        available: {
          video: [{ identifier: 'usb3_video', name: 'USB3 Video' }],
          audio: [],
        },
      };
      const executeCommand = vi.fn().mockResolvedValue({
        success: false,
        error: "Not connected: camera 'razer_kiyo_pro'.",
        errorCode: 'ERR_SOURCE_MISSING',
        errorDetails: details,
      });
      const controller = buildController(executeCommand);
      primeHappyDevice();
      const sm = (sessionController as any).sessionModel;

      const err = await controller
        .startSession({
          deviceId: 'device-id',
          civicpressSessionId: 'session-id',
          metadata: {},
        })
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(SourceMissingError);
      expect((err as SourceMissingError).code).toBe('ERR_SOURCE_MISSING');
      expect((err as SourceMissingError).details).toEqual(details);
      expect(sm.update).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          status: 'failed',
          error: expect.stringContaining('razer_kiyo_pro'),
        })
      );
    });

    it('sends a session-only sourceOverride as source_override', async () => {
      const executeCommand = vi.fn().mockResolvedValue({ success: true });
      const controller = buildController(executeCommand);
      primeHappyDevice();
      const sm = (sessionController as any).sessionModel;
      sm.create.mockImplementation(async (x: any) => ({ ...x, id: 'bsid' }));

      await controller.startSession({
        deviceId: 'device-id',
        civicpressSessionId: 'session-id',
        metadata: { sourceOverride: { video: 'usb3_video', audio: 7 as any } },
      });

      expect(executeCommand.mock.calls[0][0].payload.source_override).toEqual({
        video: 'usb3_video',
      });
    });

    it('cleanSourceOverride keeps only identifier strings', () => {
      expect(cleanSourceOverride(undefined)).toBeUndefined();
      expect(cleanSourceOverride({ video: '  ' })).toBeUndefined();
      expect(cleanSourceOverride({ video: 'a', audio: 'b', x: 'y' })).toEqual({
        video: 'a',
        audio: 'b',
      });
      expect(cleanSourceOverride({ audio: 'x'.repeat(201) })).toBeUndefined();
    });

    it('adds nothing to a session that uses its configured inputs', async () => {
      const executeCommand = vi.fn().mockResolvedValue({
        success: true,
        ack: { payload: { config_applied: { audio_source: 'usb_mic' } } },
      });
      const controller = buildController(executeCommand);
      primeHappyDevice();
      const events = (sessionController as any).deviceEventModel;
      events.create.mockClear();

      const result = await controller.startSession({
        deviceId: 'device-id',
        civicpressSessionId: 'session-id',
        metadata: {},
      });

      expect(result.metadata).toBeUndefined();
      expect(events.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ eventType: 'session.source_fallback' })
      );
    });

    it('marks the session failed and rethrows when the device never acks', async () => {
      const executeCommand = vi
        .fn()
        .mockRejectedValue(new Error('Device device-id is not connected'));
      const controller = buildController(executeCommand);
      primeHappyDevice();

      const sm = (sessionController as any).sessionModel;
      const deviceEventModel = (sessionController as any).deviceEventModel;

      await expect(
        controller.startSession({
          deviceId: 'device-id',
          civicpressSessionId: 'session-id',
          metadata: {},
        })
      ).rejects.toThrow('not connected');

      // Session was flipped to 'failed', never to 'recording'.
      expect(sm.update).toHaveBeenCalledWith(
        'bsid',
        expect.objectContaining({ status: 'failed' })
      );
      const recordingUpdate = sm.update.mock.calls.find(
        (c: any[]) => c[1]?.status === 'recording'
      );
      expect(recordingUpdate).toBeUndefined();
      expect(deviceEventModel.create).toHaveBeenCalledWith(
        expect.objectContaining({ eventType: 'session.failed' })
      );
    });
  });

  // #5 (2026-07-02 audit follow-up): quick-start spread a client-supplied
  // meetingId into linked_records unchecked, so a caller could link a session
  // draft to any arbitrary or nonexistent id. The linkage is now validated
  // against a real `meeting` record before anything is created.
  describe('quickStartSession — meeting linkage guard (#5)', () => {
    const primeConnectedIdleDevice = () => {
      mockDeviceManager.getDevice.mockResolvedValue({
        id: 'device-id',
        status: 'active',
      });
      mockConnectionTracker.isConnected.mockReturnValue(true);
      mockConnectionTracker.getConnectionState.mockReturnValue({
        state: { status: 'idle' },
      });
    };

    it('keeps the title on the session, so lists can name it', async () => {
      primeConnectedIdleDevice();
      mockRecordManager.createRecord = vi
        .fn()
        .mockResolvedValue({ id: 'record-1', type: 'session' });
      const startSession = vi
        .spyOn(sessionController, 'startSession')
        .mockResolvedValue({ id: 'bsid' } as any);

      await sessionController.quickStartSession({
        deviceId: 'device-id',
        title: '  Council, 12 December  ',
      });

      expect(startSession).toHaveBeenCalledWith({
        deviceId: 'device-id',
        civicpressSessionId: 'record-1',
        metadata: { title: 'Council, 12 December' },
      });
      startSession.mockRestore();
    });

    it('a start that fails for any reason names the draft it made, for the retry', async () => {
      primeConnectedIdleDevice();
      mockRecordManager.createRecord = vi
        .fn()
        .mockResolvedValue({ id: 'record-1', type: 'session' });
      const startSession = vi
        .spyOn(sessionController, 'startSession')
        .mockRejectedValue(new Error('Device did not answer start_session'));

      const err = await sessionController
        .quickStartSession({ deviceId: 'device-id' })
        .catch((e) => e);

      expect(err.message).toBe('Device did not answer start_session');
      expect(err.civicpressSessionId).toBe('record-1');
      startSession.mockRestore();
    });

    it('rejects a meetingId that resolves to no record (maps to 404)', async () => {
      primeConnectedIdleDevice();
      mockRecordManager.createRecord = vi.fn();
      mockRecordManager.getRecord.mockResolvedValue(null);

      await expect(
        sessionController.quickStartSession({
          deviceId: 'device-id',
          meetingId: 'nonexistent-meeting',
        })
      ).rejects.toThrow(/Meeting not found/);

      // No orphan draft: the record is never created when the linkage is bad.
      expect(mockRecordManager.createRecord).not.toHaveBeenCalled();
    });

    it('rejects a meetingId that points to a non-meeting record', async () => {
      primeConnectedIdleDevice();
      mockRecordManager.createRecord = vi.fn();
      mockRecordManager.getRecord.mockResolvedValue({
        id: 'bylaw-1',
        type: 'bylaw',
      });

      await expect(
        sessionController.quickStartSession({
          deviceId: 'device-id',
          meetingId: 'bylaw-1',
        })
      ).rejects.toThrow(/Meeting not found/);
      expect(mockRecordManager.createRecord).not.toHaveBeenCalled();
    });

    it('skips the meeting lookup entirely when no meetingId is supplied', async () => {
      primeConnectedIdleDevice();
      // Fail fast right after the (skipped) guard so we only observe that no
      // meeting lookup ran; a sentinel error distinguishes this from the guard.
      mockRecordManager.createRecord = vi
        .fn()
        .mockRejectedValue(new Error('stop-after-guard'));

      await expect(
        sessionController.quickStartSession({ deviceId: 'device-id' })
      ).rejects.toThrow('stop-after-guard');

      // getRecord is only used by the meeting-linkage guard here; with no
      // meetingId it must not run before createRecord.
      expect(mockRecordManager.getRecord).not.toHaveBeenCalled();
    });
  });

  describe('stopSession', () => {
    it('should stop a recording session', async () => {
      const sessionId = 'session-id';
      const deviceId = 'device-id';

      const mockSessionModel = (sessionController as any).sessionModel;
      mockSessionModel.getById.mockResolvedValue({
        id: sessionId,
        deviceId,
        status: 'recording',
      });

      const now = new Date();
      mockSessionModel.update.mockResolvedValue({
        id: sessionId,
        deviceId,
        status: 'stopping',
        stoppedAt: now,
      });

      const mockRoom = {
        broadcast: vi.fn(),
      };
      mockRoomManager.getRoom.mockReturnValue(mockRoom);

      const result = await sessionController.stopSession(sessionId);

      // Truthful FSM: stop leaves the session `stopping` (device still encoding +
      // uploading); the upload-finalize hook moves it to `complete` (bb-009).
      expect(result.status).toBe('stopping');
      expect(mockProtocol.createCommand).toHaveBeenCalledWith(
        'stop_session',
        expect.objectContaining({ sessionId })
      );
      expect(mockRoom.broadcast).toHaveBeenCalled();
    });

    it('should throw error if session not found', async () => {
      const mockSessionModel = (sessionController as any).sessionModel;
      mockSessionModel.getById.mockResolvedValue(null);

      await expect(
        sessionController.stopSession('unknown-session')
      ).rejects.toThrow('Session not found');
    });

    it('should return session idempotently when already stopping or complete', async () => {
      const mockSessionModel = (sessionController as any).sessionModel;
      const stoppingSession = {
        id: 'session-id',
        deviceId: 'device-id',
        status: 'stopping',
      };
      mockSessionModel.getById.mockResolvedValue(stoppingSession);

      const result = await sessionController.stopSession('session-id');

      expect(result).toEqual(stoppingSession);
      expect(result.status).toBe('stopping');
      expect(mockProtocol.createCommand).not.toHaveBeenCalled();
    });

    it('should mark pending session complete and return (no device command)', async () => {
      const sessionId = 'session-id';
      const deviceId = 'device-id';
      const mockSessionModel = (sessionController as any).sessionModel;
      mockSessionModel.getById.mockResolvedValue({
        id: sessionId,
        deviceId,
        status: 'pending',
      });
      const completedSession = {
        id: sessionId,
        deviceId,
        status: 'complete',
        stoppedAt: new Date(),
        completedAt: new Date(),
      };
      mockSessionModel.update.mockResolvedValue(completedSession);

      const result = await sessionController.stopSession(sessionId);

      expect(result.status).toBe('complete');
      expect(mockSessionModel.update).toHaveBeenCalledWith(
        sessionId,
        expect.objectContaining({ status: 'complete' })
      );
      expect(mockProtocol.createCommand).not.toHaveBeenCalled();
    });

    it('should mark failed session complete and return (no device command)', async () => {
      const sessionId = 'session-id';
      const deviceId = 'device-id';
      const mockSessionModel = (sessionController as any).sessionModel;
      mockSessionModel.getById.mockResolvedValue({
        id: sessionId,
        deviceId,
        status: 'failed',
      });
      const completedSession = {
        id: sessionId,
        deviceId,
        status: 'complete',
        stoppedAt: new Date(),
        completedAt: new Date(),
      };
      mockSessionModel.update.mockResolvedValue(completedSession);

      const result = await sessionController.stopSession(sessionId);

      expect(result.status).toBe('complete');
      expect(mockProtocol.createCommand).not.toHaveBeenCalled();
    });

    it('should throw error if session not recording (e.g. encoding)', async () => {
      const mockSessionModel = (sessionController as any).sessionModel;
      mockSessionModel.getById.mockResolvedValue({
        id: 'session-id',
        status: 'encoding',
      });

      await expect(sessionController.stopSession('session-id')).rejects.toThrow(
        'not recording'
      );
    });
  });

  describe('getSession', () => {
    it('should get session by ID', async () => {
      const sessionId = 'session-id';
      const mockSession = {
        id: sessionId,
        deviceId: 'device-id',
        status: 'recording',
      };

      const mockSessionModel = (sessionController as any).sessionModel;
      mockSessionModel.getById.mockResolvedValue(mockSession);

      const result = await sessionController.getSession(sessionId);

      expect(result).toEqual(mockSession);
    });

    it('should return null if session not found', async () => {
      const mockSessionModel = (sessionController as any).sessionModel;
      mockSessionModel.getById.mockResolvedValue(null);

      const result = await sessionController.getSession('unknown');

      expect(result).toBeNull();
    });
  });

  describe('listSessions', () => {
    it('should list sessions with filters', async () => {
      const filters = { deviceId: 'device-id', status: 'recording' };
      const mockSessions = [
        { id: 'session-1', deviceId: 'device-id', status: 'recording' },
        { id: 'session-2', deviceId: 'device-id', status: 'recording' },
      ];

      const mockSessionModel = (sessionController as any).sessionModel;
      mockSessionModel.list.mockResolvedValue(mockSessions);

      const result = await sessionController.listSessions(filters);

      expect(result).toEqual(mockSessions);
      expect(mockSessionModel.list).toHaveBeenCalledWith(filters);
    });
  });

  describe('deleteSession', () => {
    it('should delete session and clear device state when session was active', async () => {
      const sessionId = 'session-id';
      const deviceId = 'device-id';
      const mockSessionModel = (sessionController as any).sessionModel;
      mockSessionModel.getById.mockResolvedValue({
        id: sessionId,
        deviceId,
        status: 'complete',
      });
      mockSessionModel.delete.mockResolvedValue(undefined);

      mockConnectionTracker.getConnectionState.mockReturnValue({
        connected: true,
        state: { activeSessionId: sessionId },
      });

      await sessionController.deleteSession(sessionId);

      expect(mockSessionModel.delete).toHaveBeenCalledWith(sessionId);
      expect(mockConnectionTracker.updateDeviceState).toHaveBeenCalledWith(
        deviceId,
        { status: 'idle', activeSessionId: undefined }
      );
    });

    it('should delete session without clearing device state when different session active', async () => {
      const sessionId = 'session-id';
      const deviceId = 'device-id';
      const mockSessionModel = (sessionController as any).sessionModel;
      mockSessionModel.getById.mockResolvedValue({
        id: sessionId,
        deviceId,
        status: 'complete',
      });
      mockSessionModel.delete.mockResolvedValue(undefined);

      mockConnectionTracker.getConnectionState.mockReturnValue({
        connected: true,
        state: { activeSessionId: 'other-session-id' },
      });

      await sessionController.deleteSession(sessionId);

      expect(mockSessionModel.delete).toHaveBeenCalledWith(sessionId);
      expect(mockConnectionTracker.updateDeviceState).not.toHaveBeenCalled();
    });

    it('should throw if session not found', async () => {
      const mockSessionModel = (sessionController as any).sessionModel;
      mockSessionModel.getById.mockResolvedValue(null);

      await expect(
        sessionController.deleteSession('unknown-session')
      ).rejects.toThrow('Session not found');
      expect(mockSessionModel.delete).not.toHaveBeenCalled();
    });
  });

  describe('linkFileToSession', () => {
    it('merges the capture block (device + av_file + redaction pending) without attaching the raw publicly', async () => {
      const mockSessionModel = (sessionController as any).sessionModel;
      mockSessionModel.getById.mockResolvedValue({
        id: 'bs-1',
        deviceId: 'bb-001',
        civicpressSessionId: 'pv-2026-06-09',
        metadata: {},
      });
      mockSessionModel.update.mockResolvedValue({});
      mockRecordManager.getRecord.mockResolvedValue({
        id: 'pv-2026-06-09',
        type: 'session',
        attachedFiles: [],
      });

      await sessionController.linkFileToSession('bs-1', 'storage-uuid-1');

      // Routed through the concurrency-safe mergeCapture (FA-BB-002 E)…
      expect(mockRecordManager.mergeCapture).toHaveBeenCalledWith(
        'pv-2026-06-09',
        {
          device: 'bb-001',
          av_file: 'storage-uuid-1',
          redaction_status: 'pending',
          // Re-audit: a (re-)linked av_file clears any prior public variant so a
          // re-recorded session never keeps serving the old recording.
          public_file: null,
          redaction_attempts: 0,
        },
        expect.objectContaining({ username: 'system' }),
        expect.objectContaining({ precondition: expect.any(Function) })
      );
      // …and FA-BB-002 fail-closed: no appendAttachedFile — the raw is never
      // attached to the public record; only the redaction worker attaches the
      // verified public_file.
      const options = mockRecordManager.mergeCapture.mock.calls[0][3];
      expect(options.appendAttachedFile).toBeUndefined();
      expect(mockSessionModel.update).toHaveBeenCalled();
    });

    it('is idempotent — the precondition declines when capture.av_file is already this file', async () => {
      const mockSessionModel = (sessionController as any).sessionModel;
      mockSessionModel.getById.mockResolvedValue({
        id: 'bs-1',
        deviceId: 'bb-001',
        civicpressSessionId: 'pv-x',
        metadata: {
          recording: {
            fileId: 'storage-uuid-1',
            filePath: '/api/v1/storage/files/storage-uuid-1',
          },
        },
      });
      mockRecordManager.getRecord.mockResolvedValue({
        id: 'pv-x',
        type: 'session',
        attachedFiles: [],
        metadata: {
          capture: { device: 'bb-001', av_file: 'storage-uuid-1' },
        },
      });

      await sessionController.linkFileToSession('bs-1', 'storage-uuid-1');

      // mergeCapture returned null (precondition) and the session already
      // points at the file → no session-side effects.
      await expect(
        mockRecordManager.mergeCapture.mock.results[0].value
      ).resolves.toBeNull();
      expect(mockSessionModel.update).not.toHaveBeenCalled();
    });

    it('P1-G: a retried link whose record write already landed finishes the session metadata', async () => {
      const mockSessionModel = (sessionController as any).sessionModel;
      mockSessionModel.getById.mockResolvedValue({
        id: 'bs-1',
        deviceId: 'bb-001',
        civicpressSessionId: 'pv-x',
        metadata: {},
      });
      mockRecordManager.getRecord.mockResolvedValue({
        id: 'pv-x',
        type: 'session',
        attachedFiles: [],
        metadata: {
          capture: { device: 'bb-001', av_file: 'storage-uuid-1' },
        },
      });

      await sessionController.linkFileToSession('bs-1', 'storage-uuid-1');

      await expect(
        mockRecordManager.mergeCapture.mock.results[0].value
      ).resolves.toBeNull(); // the record is not written again
      expect(mockSessionModel.update).toHaveBeenCalledWith('bs-1', {
        metadata: {
          recording: {
            fileId: 'storage-uuid-1',
            filePath: '/api/v1/storage/files/storage-uuid-1',
          },
        },
      });
    });

    it('preserves manifest segments already on the record when the A/V file is linked', async () => {
      const mockSessionModel = (sessionController as any).sessionModel;
      mockSessionModel.getById.mockResolvedValue({
        id: 'bs-1',
        deviceId: 'bb-001',
        civicpressSessionId: 'pv-x',
        metadata: {},
      });
      mockSessionModel.update.mockResolvedValue({});
      // The manifest arrived first and wrote segments + timing.
      mockRecordManager.getRecord.mockResolvedValue({
        id: 'pv-x',
        type: 'session',
        attachedFiles: [],
        metadata: {
          capture: {
            device: 'bb-001',
            duration_s: 120,
            segments: [{ start: 0, end: 60, visibility: 'public' }],
          },
        },
      });

      await sessionController.linkFileToSession('bs-1', 'storage-uuid-1');

      const written =
        await mockRecordManager.mergeCapture.mock.results[0].value;
      expect(written.av_file).toBe('storage-uuid-1');
      expect(written.redaction_status).toBe('pending');
      // segments + timing from the manifest survive the finalize write.
      expect(written.segments).toEqual([
        { start: 0, end: 60, visibility: 'public' },
      ]);
      expect(written.duration_s).toBe(120);
    });
  });

  describe('applySessionManifest', () => {
    it('merges capture.segments + timing onto the session record via mergeCapture', async () => {
      mockRecordManager.getRecord.mockResolvedValue({
        id: 'pv-1',
        type: 'session',
        metadata: {},
      });

      const segments = [
        { start: 0, end: 60, visibility: 'public' },
        { start: 60, end: 90, visibility: 'in_camera' },
      ];
      await sessionController.applySessionManifest('pv-1', {
        device: 'bb-001',
        duration_s: 90,
        segments,
      });

      expect(mockRecordManager.mergeCapture).toHaveBeenCalledWith(
        'pv-1',
        { device: 'bb-001', duration_s: 90, segments, segments_av_file: null },
        expect.objectContaining({ username: 'system' })
      );
    });

    it('merges onto an existing capture block (keeps the av_file from finalize)', async () => {
      // The A/V upload finalized first and wrote device + av_file.
      mockRecordManager.getRecord.mockResolvedValue({
        id: 'pv-2',
        type: 'session',
        metadata: { capture: { device: 'bb-001', av_file: 'av-uuid-9' } },
      });

      await sessionController.applySessionManifest('pv-2', {
        segments: [{ start: 0, end: 30, visibility: 'public' }],
      });

      const written =
        await mockRecordManager.mergeCapture.mock.results[0].value;
      expect(written.av_file).toBe('av-uuid-9'); // not clobbered
      expect(written.device).toBe('bb-001');
      expect(written.segments).toEqual([
        { start: 0, end: 30, visibility: 'public' },
      ]);
    });

    it('ignores a manifest av_file — only upload-finalize may bind it (FA-BB-013)', async () => {
      mockRecordManager.getRecord.mockResolvedValue({
        id: 'pv-3',
        type: 'session',
        metadata: { capture: { device: 'bb-001', av_file: 'av-uuid-9' } },
      });

      await sessionController.applySessionManifest('pv-3', {
        av_file: 'attacker-chosen-uuid',
        segments: [{ start: 0, end: 30, visibility: 'public' }],
      });

      // The overlay handed to mergeCapture never contains av_file…
      const overlay = mockRecordManager.mergeCapture.mock.calls[0][1];
      expect(overlay.av_file).toBeUndefined();
      // …so the merged capture keeps the finalize-bound file.
      const written =
        await mockRecordManager.mergeCapture.mock.results[0].value;
      expect(written.av_file).toBe('av-uuid-9'); // manifest could not repoint it
    });

    it('throws when the session record does not exist', async () => {
      mockRecordManager.getRecord.mockResolvedValue(null);
      await expect(
        sessionController.applySessionManifest('missing', { segments: [] })
      ).rejects.toThrow(/Session record not found/);
    });
  });

  describe('overrideRedaction (FA-BB-002 G)', () => {
    it('retry re-queues the redaction with attempts reset', async () => {
      mockRecordManager.getRecord.mockResolvedValue({
        id: 'pv-1',
        type: 'session',
        metadata: {
          capture: {
            device: 'bb-001',
            av_file: 'raw-1',
            redaction_status: 'awaiting_visibility',
            redaction_attempts: 5,
          },
        },
      });

      const capture = await sessionController.overrideRedaction(
        'pv-1',
        'retry',
        'clerk-admin'
      );

      const patch = mockRecordManager.mergeCapture.mock.calls[0][1];
      expect(patch.redaction_status).toBe('pending');
      expect(patch.redaction_attempts).toBe(0);
      expect(patch.all_public).toBeNull(); // an earlier attestation ends
      // P0-E: back on the automatic path, the hold reason no longer applies.
      expect(patch.redaction_hold_reason).toBeNull();
      expect(patch.redaction_last_error).toBeNull();
      expect(capture.av_file).toBe('raw-1');
    });

    it('publish_public sets the operator attestation and re-queues', async () => {
      mockRecordManager.getRecord.mockResolvedValue({
        id: 'pv-1',
        type: 'session',
        metadata: {
          capture: {
            device: 'bb-001',
            av_file: 'raw-1',
            redaction_status: 'awaiting_visibility',
          },
        },
      });

      await sessionController.overrideRedaction(
        'pv-1',
        'publish_public',
        'clerk-admin'
      );

      const patch = mockRecordManager.mergeCapture.mock.calls[0][1];
      expect(patch.all_public).toBe(true);
      expect(patch.redaction_status).toBe('pending'); // worker still publishes
    });

    it('rejects a record with no captured recording', async () => {
      mockRecordManager.getRecord.mockResolvedValue({
        id: 'pv-1',
        type: 'session',
        metadata: { capture: { device: 'bb-001' } },
      });
      await expect(
        sessionController.overrideRedaction('pv-1', 'retry', 'x')
      ).rejects.toThrow(/no captured recording/);
    });

    it('throws when the record does not exist', async () => {
      mockRecordManager.getRecord.mockResolvedValue(null);
      await expect(
        sessionController.overrideRedaction('missing', 'retry', 'x')
      ).rejects.toThrow(/Session record not found/);
    });
  });
  describe('setSessionVisibility — device-confirmed (fail-closed)', () => {
    const buildController = (executeCommand?: any) => {
      const controller = new SessionController(
        mockDeviceManager,
        mockConnectionTracker,
        mockRoomManager,
        mockProtocol,
        mockRecordManager,
        (sessionController as any).db,
        mockLogger,
        executeCommand ? ({ executeCommand } as any) : undefined
      );
      (controller as any).sessionModel = (
        sessionController as any
      ).sessionModel;
      (controller as any).deviceEventModel = (
        sessionController as any
      ).deviceEventModel;
      return controller;
    };

    const primeSession = (overrides: Record<string, unknown> = {}) => {
      const sm = (sessionController as any).sessionModel;
      const row = {
        id: 'bsid',
        deviceId: 'device-id',
        status: 'recording',
        metadata: { quality: 'high' },
        ...overrides,
      };
      sm.getById.mockResolvedValue(row);
      sm.update.mockImplementation(async (_id: string, patch: any) => ({
        ...row,
        ...patch,
      }));
      return sm;
    };

    it('stores the new visibility only after the device acks', async () => {
      const executeCommand = vi.fn().mockResolvedValue({ success: true });
      const sm = primeSession();

      const result = await buildController(executeCommand).setSessionVisibility(
        'bsid',
        'in_camera',
        7
      );

      expect(executeCommand).toHaveBeenCalledWith({
        deviceId: 'device-id',
        action: 'set_visibility',
        payload: {
          sessionId: 'bsid',
          visibility: 'in_camera',
          record_private: false,
        },
        source: { type: 'user', userId: 7 },
      });
      expect(result.metadata.visibility?.current).toBe('in_camera');
      expect(result.metadata.visibility?.transitions).toEqual([
        { visibility: 'in_camera', at: result.metadata.visibility?.changedAt },
      ]);
      // Unrelated metadata survives the write.
      expect(result.metadata.quality).toBe('high');
      // Confirmed at once: nothing is left of the press itself.
      expect(result.metadata.unconfirmedCloses).toBeUndefined();
      expect(sm.update).toHaveBeenCalledTimes(2);
    });

    it('a confirmed switch drops an earlier disagreement flag', async () => {
      const executeCommand = vi.fn().mockResolvedValue({ success: true });
      primeSession({
        metadata: {
          quality: 'high',
          visibilityMismatch: { deviceReports: 'public', since: 'x' },
        },
      });

      const result = await buildController(executeCommand).setSessionVisibility(
        'bsid',
        'in_camera',
        7
      );

      expect(result.metadata.visibilityMismatch).toBeUndefined();
      expect(result.metadata.visibility?.current).toBe('in_camera');
      expect(result.metadata.quality).toBe('high');
    });

    it('appends to the transition history on each confirmed change', async () => {
      const executeCommand = vi.fn().mockResolvedValue({ success: true });
      primeSession({
        metadata: {
          visibility: {
            current: 'in_camera',
            changedAt: '2026-01-01T00:00:00.000Z',
            transitions: [
              { visibility: 'in_camera', at: '2026-01-01T00:00:00.000Z' },
            ],
          },
        },
      });

      const result = await buildController(executeCommand).setSessionVisibility(
        'bsid',
        'public'
      );

      expect(result.metadata.visibility?.current).toBe('public');
      expect(
        result.metadata.visibility?.transitions.map((x) => x.visibility)
      ).toEqual(['in_camera', 'public']);
    });

    it('keeps only the time of the press when the device does not ack', async () => {
      const executeCommand = vi
        .fn()
        .mockResolvedValue({ success: false, error: 'Device not connected' });
      const sm = primeSession();

      await expect(
        buildController(executeCommand).setSessionVisibility(
          'bsid',
          'in_camera'
        )
      ).rejects.toMatchObject({
        name: 'VisibilityNotConfirmedError',
        message: 'Device not connected',
      });
      expect(sm.update).toHaveBeenCalledTimes(1);
      expect(sm.update).toHaveBeenCalledWith('bsid', {
        metadata: {
          quality: 'high', // no visibility: it did not change
          unconfirmedCloses: [{ at: expect.any(String) }],
        },
      });
    });

    it('a public switch that is not confirmed stores nothing', async () => {
      const sm = primeSession();
      await expect(
        buildController(
          vi.fn().mockResolvedValue({ success: false, error: 'timeout' })
        ).setSessionVisibility('bsid', 'public')
      ).rejects.toMatchObject({ name: 'VisibilityNotConfirmedError' });
      expect(sm.update).not.toHaveBeenCalled();
    });

    it('refuses (no best-effort send) when there is no command service to confirm with', async () => {
      const sm = primeSession();

      await expect(
        buildController().setSessionVisibility('bsid', 'in_camera')
      ).rejects.toMatchObject({ name: 'VisibilityNotConfirmedError' });
      expect(sm.update).toHaveBeenCalledWith('bsid', {
        metadata: {
          quality: 'high',
          unconfirmedCloses: [{ at: expect.any(String) }],
        },
      });
      expect(mockProtocol.createCommand).not.toHaveBeenCalled();
    });

    it('rejects a session that is not recording, without contacting the device', async () => {
      const executeCommand = vi.fn();
      primeSession({ status: 'stopping' });

      await expect(
        buildController(executeCommand).setSessionVisibility(
          'bsid',
          'in_camera'
        )
      ).rejects.toThrow('is not recording');
      expect(executeCommand).not.toHaveBeenCalled();
    });

    it('rejects an unknown session', async () => {
      const executeCommand = vi.fn();
      (sessionController as any).sessionModel.getById.mockResolvedValue(null);

      await expect(
        buildController(executeCommand).setSessionVisibility('nope', 'public')
      ).rejects.toThrow('Session not found');
      expect(executeCommand).not.toHaveBeenCalled();
    });
  });
  describe('a recording the device has lost', () => {
    const buildController = (executeCommand?: any) => {
      const controller = new SessionController(
        mockDeviceManager,
        mockConnectionTracker,
        mockRoomManager,
        mockProtocol,
        mockRecordManager,
        (sessionController as any).db,
        mockLogger,
        executeCommand ? ({ executeCommand } as any) : undefined
      );
      (controller as any).sessionModel = (
        sessionController as any
      ).sessionModel;
      (controller as any).deviceEventModel = (
        sessionController as any
      ).deviceEventModel;
      return controller;
    };
    const live = {
      id: 'bsid',
      deviceId: 'device-id',
      status: 'recording',
      metadata: {},
    };
    const prime = () => {
      const sm = (sessionController as any).sessionModel;
      mockDeviceManager.getDevice.mockResolvedValue({ id: 'device-id' });
      sm.list.mockResolvedValue([live]);
      sm.getById.mockResolvedValue(live);
      sm.update.mockImplementation(async (_id: string, patch: any) => ({
        ...live,
        ...patch,
      }));
      return sm;
    };
    const T0 = 1_000_000;

    describe('reconcileWithDeviceReport', () => {
      it('leaves a session alone while the device reports recording it', async () => {
        const sm = prime();
        const controller = buildController();
        for (const t of [T0, T0 + 30_000, T0 + 60_000]) {
          expect(
            await controller.reconcileWithDeviceReport(
              'device-id',
              { sessionId: 'bsid' },
              t
            )
          ).toEqual([]);
        }
        expect(sm.update).not.toHaveBeenCalled();
        // Only this device's recording sessions are ever considered.
        expect(sm.list).toHaveBeenCalledWith({
          deviceId: 'device-id',
          status: 'recording',
        });
      });

      it('never acts on a single report that disowns the session', async () => {
        const sm = prime();
        const result = await buildController().reconcileWithDeviceReport(
          'device-id',
          { sessionId: null },
          T0
        );
        expect(result).toEqual([]);
        expect(sm.update).not.toHaveBeenCalled();
      });

      it('marks the session failed once the device has disowned it past the grace period', async () => {
        const sm = prime();
        const controller = buildController();
        await controller.reconcileWithDeviceReport(
          'device-id',
          { sessionId: null },
          T0
        );
        const result = await controller.reconcileWithDeviceReport(
          'device-id',
          { sessionId: null },
          T0 + 30_000
        );

        expect(result.map((x) => x.id)).toEqual(['bsid']);
        expect(sm.update).toHaveBeenCalledWith(
          'bsid',
          expect.objectContaining({ status: 'failed' })
        );
        expect(mockConnectionTracker.updateDeviceState).toHaveBeenCalledWith(
          'device-id',
          { status: 'idle', activeSessionId: undefined }
        );
      });

      it('fails a session the device could not start at once, with its reason', async () => {
        const sm = prime();
        const failedStart = {
          ...live,
          metadata: {
            captureAlerts: [
              {
                kind: 'start_failed',
                part: null,
                detail: 'refusing to record without audio',
              },
            ],
          },
        };
        sm.list.mockResolvedValue([failedStart]);
        sm.getById.mockResolvedValue(failedStart);
        const controller = buildController();
        const result = await controller.reconcileWithDeviceReport(
          'device-id',
          { sessionId: null },
          T0
        );
        expect(result.map((x) => x.id)).toEqual(['bsid']);
        expect(sm.update).toHaveBeenCalledWith(
          'bsid',
          expect.objectContaining({
            status: 'failed',
            error: expect.stringMatching(
              /never started.*Device: refusing to record without audio/
            ),
          })
        );
      });

      it('does not fail at once a session whose failed start then recovered', async () => {
        const sm = prime();
        const recovered = {
          ...live,
          metadata: {
            captureAlerts: [
              { kind: 'start_failed', part: null, detail: 'no audio' },
              { kind: 'recovered', part: 1, detail: '' },
            ],
          },
        };
        sm.list.mockResolvedValue([recovered]);
        sm.getById.mockResolvedValue(recovered);
        const result = await buildController().reconcileWithDeviceReport(
          'device-id',
          { sessionId: null },
          T0
        );
        // Not "never started": the normal loss grace applies instead.
        expect(result).toEqual([]);
        expect(sm.update).not.toHaveBeenCalled();
      });

      it('does not fail a start_failed session the device still reports recording', async () => {
        const sm = prime();
        const resumed = {
          ...live,
          metadata: { captureAlerts: [{ kind: 'start_failed', part: null }] },
        };
        sm.list.mockResolvedValue([resumed]);
        sm.getById.mockResolvedValue(resumed);
        const result = await buildController().reconcileWithDeviceReport(
          'device-id',
          { sessionId: 'bsid' },
          T0
        );
        expect(result).toEqual([]);
        expect(sm.update).not.toHaveBeenCalled();
      });

      it('does not act inside the grace period, however many reports arrive', async () => {
        const sm = prime();
        const controller = buildController();
        for (const t of [T0, T0 + 5_000, T0 + 24_999]) {
          await controller.reconcileWithDeviceReport(
            'device-id',
            { sessionId: null },
            t
          );
        }
        expect(sm.update).not.toHaveBeenCalled();
      });

      it('forgives a stale report: a later matching report resets the clock', async () => {
        const sm = prime();
        const controller = buildController();
        // Built just before start_session landed, delivered just after.
        await controller.reconcileWithDeviceReport(
          'device-id',
          { sessionId: null },
          T0
        );
        await controller.reconcileWithDeviceReport(
          'device-id',
          { sessionId: 'bsid' },
          T0 + 30_000
        );
        // A much later single miss is again just one report.
        await controller.reconcileWithDeviceReport(
          'device-id',
          { sessionId: null },
          T0 + 600_000
        );
        expect(sm.update).not.toHaveBeenCalled();
      });

      it('treats the device recording a DIFFERENT session as having lost this one', async () => {
        const sm = prime();
        const controller = buildController();
        await controller.reconcileWithDeviceReport(
          'device-id',
          { sessionId: 'other' },
          T0
        );
        await controller.reconcileWithDeviceReport(
          'device-id',
          { sessionId: 'other' },
          T0 + 30_000
        );
        expect(sm.update).toHaveBeenCalledWith(
          'bsid',
          expect.objectContaining({ status: 'failed' })
        );
      });

      it('resolves a device given by its UUID to its database id', async () => {
        const sm = prime();
        mockDeviceManager.getDevice.mockResolvedValue(null);
        mockDeviceManager.getDeviceByUuid = vi
          .fn()
          .mockResolvedValue({ id: 'device-id' });
        await buildController().reconcileWithDeviceReport(
          'the-uuid',
          { sessionId: 'bsid' },
          T0
        );
        expect(sm.list).toHaveBeenCalledWith({
          deviceId: 'device-id',
          status: 'recording',
        });
      });
    });

    describe('a stopped session whose recording is not on its way', () => {
      const stopped = (metadata: any = {}) => ({
        id: 'bsid',
        deviceId: 'device-id',
        status: 'stopping',
        metadata,
      });
      const primeStopped = (session: any) => {
        const sm = prime();
        sm.list.mockImplementation(async (filter: any) =>
          filter.status === 'stopping' ? [session] : []
        );
        return sm;
      };
      const report = (controller: any, r: any, at: number) =>
        controller.reconcileWithDeviceReport('device-id', r, at);
      const idle = { sessionId: null, uploadsPending: 0 };

      it('is left alone while the device still holds the session', async () => {
        const sm = primeStopped(stopped());
        const controller = buildController();
        for (const t of [T0, T0 + 60_000, T0 + 600_000]) {
          await report(controller, { sessionId: 'bsid', uploadsPending: 0 }, t);
        }
        expect(sm.update).not.toHaveBeenCalled();
      });

      it('is left alone while an upload is queued or running, however long', async () => {
        const sm = primeStopped(stopped());
        const controller = buildController();
        for (const t of [T0, T0 + 60_000, T0 + 3_600_000]) {
          await report(controller, { sessionId: null, uploadsPending: 1 }, t);
        }
        expect(sm.update).not.toHaveBeenCalled();
      });

      it('is not flagged inside the grace period', async () => {
        const sm = primeStopped(stopped());
        const controller = buildController();
        for (const t of [T0, T0 + 30_000, T0 + 59_999]) {
          await report(controller, idle, t);
        }
        expect(sm.update).not.toHaveBeenCalled();
      });

      it('is flagged, not failed, once the device has had nothing to send past the grace', async () => {
        const sm = primeStopped(stopped({ quality: 'high' }));
        const events = (sessionController as any).deviceEventModel;
        events.create.mockClear();
        const controller = buildController();
        await report(controller, idle, T0);
        await report(controller, idle, T0 + 60_000);

        expect(sm.update).toHaveBeenCalledTimes(1);
        const [id, patch] = sm.update.mock.calls[0];
        expect(id).toBe('bsid');
        expect(patch.metadata).toEqual({
          quality: 'high',
          uploadMissing: { since: new Date(T0).toISOString() },
        });
        // The recording may still be on the device: never failed from here.
        expect(patch.status).toBeUndefined();
        expect(events.create).toHaveBeenCalledWith(
          expect.objectContaining({
            eventType: 'session.upload_missing',
            eventData: { sessionId: 'bsid' },
          })
        );
      });

      it('is flagged once, not again on every later report', async () => {
        const sm = primeStopped(stopped({ uploadMissing: { since: 'x' } }));
        const controller = buildController();
        for (const t of [T0, T0 + 60_000, T0 + 120_000]) {
          await report(controller, idle, t);
        }
        expect(sm.update).not.toHaveBeenCalled();
      });

      describe('the device said the capture never started (start_failed)', () => {
        const neverStarted = (extra: any = {}) =>
          stopped({
            captureAlerts: [{ kind: 'start_failed', part: null }],
            ...extra,
          });
        const primeNever = (session: any) => {
          const sm = primeStopped(session);
          sm.getById.mockResolvedValue(session);
          return sm;
        };

        it('is failed (not left "finishing") once nothing came past the grace', async () => {
          const session = neverStarted({ quality: 'high' });
          const sm = primeNever(session);
          const events = (sessionController as any).deviceEventModel;
          events.create.mockClear();
          const controller = buildController();
          const tracker = (controller as any).connectionTracker;
          const spy = vi.spyOn(tracker, 'updateDeviceState');
          await report(controller, idle, T0);
          await report(controller, idle, T0 + 60_000);

          expect(sm.update).toHaveBeenCalledTimes(1);
          const [id, patch] = sm.update.mock.calls[0];
          expect(id).toBe('bsid');
          expect(patch.status).toBe('failed');
          expect(patch.error).toMatch(/never started/);
          expect(patch.metadata.uploadMissing).toBeUndefined();
          expect(events.create).toHaveBeenCalledWith(
            expect.objectContaining({ eventType: 'session.never_started' })
          );
          // The device may be recording the next session: not touched.
          expect(spy).not.toHaveBeenCalled();
        });

        it('an already-flagged one is failed on the next report', async () => {
          const session = neverStarted({ uploadMissing: { since: 'x' } });
          const sm = primeNever(session);
          const controller = buildController();
          await report(controller, idle, T0);
          expect(sm.update).toHaveBeenCalledTimes(1);
          expect(sm.update.mock.calls[0][1].status).toBe('failed');
        });

        it('is left alone while an upload is on its way', async () => {
          const sm = primeNever(neverStarted());
          const controller = buildController();
          for (const t of [T0, T0 + 60_000, T0 + 600_000]) {
            await report(controller, { sessionId: null, uploadsPending: 1 }, t);
          }
          expect(sm.update).not.toHaveBeenCalled();
        });

        it('is not failed if it is no longer stopping when re-read', async () => {
          const session = neverStarted({ uploadMissing: { since: 'x' } });
          const sm = primeNever(session);
          sm.getById.mockResolvedValue({ ...session, status: 'complete' });
          const controller = buildController();
          await report(controller, idle, T0);
          expect(sm.update).not.toHaveBeenCalled();
        });
      });

      describe('when the report lists its outbox (which recordings are pending)', () => {
        const withOutbox = (rows: any[]) => ({
          sessionId: null,
          uploadsPending: rows.length,
          pendingRecordings: rows,
        });

        it("another session's upload does not keep this one on its way", async () => {
          const sm = primeStopped(stopped());
          const controller = buildController();
          const other = withOutbox([{ sessionId: 'other' }]);
          await report(controller, other, T0);
          await report(controller, other, T0 + 60_000);
          expect(sm.update).toHaveBeenCalledTimes(1);
          expect(sm.update.mock.calls[0][1].metadata.uploadMissing).toEqual({
            since: new Date(T0).toISOString(),
          });
        });

        it('a flagged session keeps its flag while another session uploads (no flapping)', async () => {
          const sm = primeStopped(stopped({ uploadMissing: { since: 'x' } }));
          const events = (sessionController as any).deviceEventModel;
          events.create.mockClear();
          const controller = buildController();
          for (const t of [T0, T0 + 60_000, T0 + 120_000]) {
            await report(controller, withOutbox([{ sessionId: 'other' }]), t);
            await report(controller, idle, t + 30_000);
          }
          expect(sm.update).not.toHaveBeenCalled();
          expect(events.create).not.toHaveBeenCalled();
        });

        it('its own outbox row keeps it on its way, however long', async () => {
          const sm = primeStopped(stopped());
          const controller = buildController();
          for (const t of [T0, T0 + 60_000, T0 + 3_600_000]) {
            await report(controller, withOutbox([{ sessionId: 'bsid' }]), t);
          }
          expect(sm.update).not.toHaveBeenCalled();
        });

        it('a row for its record counts, unless the session tracks another device recording', async () => {
          const row = { sessionId: 'dev-1', civicpressSessionId: 'rec-1' };
          const sm = primeStopped({
            ...stopped(),
            civicpressSessionId: 'rec-1',
          });
          const controller = buildController();
          for (const t of [T0, T0 + 600_000]) {
            await report(controller, withOutbox([row]), t);
          }
          expect(sm.update).not.toHaveBeenCalled();

          const sm2 = primeStopped({
            ...stopped({ deviceRecording: { deviceSessionId: 'dev-2' } }),
            civicpressSessionId: 'rec-1',
          });
          const controller2 = buildController();
          await report(controller2, withOutbox([row]), T0);
          await report(controller2, withOutbox([row]), T0 + 60_000);
          expect(sm2.update).toHaveBeenCalledTimes(1);
        });

        it('an empty list is "nothing on its way", even if the count says otherwise', async () => {
          const sm = primeStopped(stopped());
          const controller = buildController();
          const r = {
            sessionId: null,
            uploadsPending: 3,
            pendingRecordings: [],
          };
          await report(controller, r, T0);
          await report(controller, r, T0 + 60_000);
          expect(sm.update).toHaveBeenCalledTimes(1);
        });
      });

      it('loses the flag if the device starts sending after all', async () => {
        const sm = primeStopped(
          stopped({ quality: 'high', uploadMissing: { since: 'x' } })
        );
        await report(
          buildController(),
          { sessionId: null, uploadsPending: 1 },
          T0
        );
        expect(sm.update).toHaveBeenCalledTimes(1);
        expect(sm.update.mock.calls[0][1].metadata).toEqual({
          quality: 'high',
        });
      });

      it('a report with something pending resets the clock', async () => {
        const sm = primeStopped(stopped());
        const controller = buildController();
        await report(controller, idle, T0);
        await report(
          controller,
          { sessionId: null, uploadsPending: 1 },
          T0 + 30_000
        );
        await report(controller, idle, T0 + 61_000);
        expect(sm.update).not.toHaveBeenCalled();
      });

      it('says nothing for an appliance that does not report its upload queue', async () => {
        const sm = primeStopped(stopped());
        const controller = buildController();
        for (const t of [T0, T0 + 60_000, T0 + 600_000]) {
          await report(controller, { sessionId: null }, t);
        }
        expect(sm.update).not.toHaveBeenCalled();
        expect(sm.list).not.toHaveBeenCalledWith(
          expect.objectContaining({ status: 'stopping' })
        );
      });
    });

    describe('the device reports public / in camera', () => {
      const primeWith = (metadata: any) => {
        const sm = prime();
        const session = { ...live, metadata };
        sm.list.mockResolvedValue([session]);
        sm.getById.mockResolvedValue(session);
        return sm;
      };
      const report = (controller: any, visibility: any, at: number) =>
        controller.reconcileWithDeviceReport(
          'device-id',
          { sessionId: 'bsid', visibility },
          at
        );
      const inCamera = {
        visibility: { current: 'in_camera', changedAt: 'x', transitions: [] },
      };

      it('says nothing while the device agrees with the record', async () => {
        const sm = primeWith(inCamera);
        const controller = buildController();
        for (const t of [T0, T0 + 30_000, T0 + 60_000]) {
          await report(controller, 'in_camera', t);
        }
        expect(sm.update).not.toHaveBeenCalled();
      });

      it('treats a session with no recorded switch as public', async () => {
        const sm = primeWith({});
        const controller = buildController();
        await report(controller, 'public', T0);
        await report(controller, 'public', T0 + 30_000);
        expect(sm.update).not.toHaveBeenCalled();
      });

      it('does not flag one disagreeing report (it may have crossed a switch)', async () => {
        const sm = primeWith(inCamera);
        await report(buildController(), 'public', T0);
        expect(sm.update).not.toHaveBeenCalled();
      });

      it('flags it when the device keeps reporting public while we show in camera', async () => {
        const sm = primeWith(inCamera);
        const events = (sessionController as any).deviceEventModel;
        events.create.mockClear();
        const controller = buildController();
        await report(controller, 'public', T0);
        await report(controller, 'public', T0 + 30_000);

        expect(sm.update).toHaveBeenCalledTimes(1);
        const [, patch] = sm.update.mock.calls[0];
        expect(patch.metadata.visibilityMismatch).toEqual({
          deviceReports: 'public',
          since: new Date(T0).toISOString(),
        });
        // Our own record is not rewritten: the operator is told, not overruled.
        expect(patch.metadata.visibility.current).toBe('in_camera');
        expect(patch.status).toBeUndefined();
        expect(events.create).toHaveBeenCalledWith(
          expect.objectContaining({
            eventType: 'session.visibility_mismatch',
            eventData: {
              sessionId: 'bsid',
              recorded: 'in_camera',
              deviceReports: 'public',
            },
          })
        );
      });

      it('flags the other direction too: device in camera, record public', async () => {
        const sm = primeWith({});
        const controller = buildController();
        await report(controller, 'in_camera', T0);
        await report(controller, 'in_camera', T0 + 30_000);
        expect(
          sm.update.mock.calls[0][1].metadata.visibilityMismatch.deviceReports
        ).toBe('in_camera');
      });

      it('a matching report in between resets the clock', async () => {
        const sm = primeWith(inCamera);
        const controller = buildController();
        await report(controller, 'public', T0);
        await report(controller, 'in_camera', T0 + 30_000);
        await report(controller, 'public', T0 + 60_000);
        expect(sm.update).not.toHaveBeenCalled();
      });

      it('does not write the same flag again on every report', async () => {
        const sm = primeWith({
          ...inCamera,
          visibilityMismatch: { deviceReports: 'public', since: 'x' },
        });
        const controller = buildController();
        for (const t of [T0, T0 + 30_000, T0 + 60_000]) {
          await report(controller, 'public', t);
        }
        expect(sm.update).not.toHaveBeenCalled();
      });

      it('clears the flag as soon as the device agrees again', async () => {
        const sm = primeWith({
          ...inCamera,
          visibilityMismatch: { deviceReports: 'public', since: 'x' },
        });
        await report(buildController(), 'in_camera', T0);
        expect(sm.update).toHaveBeenCalledTimes(1);
        const [, patch] = sm.update.mock.calls[0];
        expect(patch.metadata.visibilityMismatch).toBeUndefined();
        expect(patch.metadata.visibility.current).toBe('in_camera');
      });

      it('ignores appliances that do not report visibility, and junk values', async () => {
        const sm = primeWith(inCamera);
        const controller = buildController();
        for (const v of [undefined, null, 'secret', undefined]) {
          await report(controller, v, T0 + 100_000);
        }
        await report(controller, undefined, T0 + 200_000);
        expect(sm.update).not.toHaveBeenCalled();
      });
    });

    describe('stopSession', () => {
      it('fails the session instead of parking it in stopping when the device has no such session', async () => {
        const sm = prime();
        const executeCommand = vi.fn().mockResolvedValue({
          success: false,
          error: 'Failed to stop session (no active session)',
          errorCode: 'ERR_SESSION_NOT_ACTIVE',
        });

        await buildController(executeCommand).stopSession('bsid');

        expect(executeCommand).toHaveBeenCalledWith(
          expect.objectContaining({
            deviceId: 'device-id',
            action: 'stop_session',
            payload: { sessionId: 'bsid' },
          })
        );
        const statuses = sm.update.mock.calls.map((c: any[]) => c[1].status);
        expect(statuses).toContain('failed');
        expect(statuses).not.toContain('stopping');
      });

      it.each([
        ['acknowledged', { success: true }],
        ['timed out', { success: false, errorCode: 'TIMEOUT' }],
        [
          'device unreachable',
          { success: false, errorCode: 'DEVICE_NOT_CONNECTED' },
        ],
      ])('records the stop as before when it is %s', async (_n, answer) => {
        const sm = prime();
        await buildController(vi.fn().mockResolvedValue(answer)).stopSession(
          'bsid'
        );
        const statuses = sm.update.mock.calls.map((c: any[]) => c[1].status);
        expect(statuses).toEqual(['stopping']);
      });
    });

    describe('setSessionVisibility', () => {
      it('ends the session and says so when the device answers that it has none', async () => {
        const sm = prime();
        const executeCommand = vi.fn().mockResolvedValue({
          success: false,
          error: 'no active session',
          errorCode: 'ERR_SESSION_NOT_ACTIVE',
        });

        await expect(
          buildController(executeCommand).setSessionVisibility('bsid', 'public')
        ).rejects.toMatchObject({ name: 'SessionLostOnDeviceError' });
        expect(sm.update).toHaveBeenCalledWith(
          'bsid',
          expect.objectContaining({ status: 'failed' })
        );
      });

      it('keeps the session recording on any other failure (a retry may work)', async () => {
        const sm = prime();
        const executeCommand = vi.fn().mockResolvedValue({
          success: false,
          error: 'Command timeout',
          errorCode: 'TIMEOUT',
        });

        await expect(
          buildController(executeCommand).setSessionVisibility('bsid', 'public')
        ).rejects.toMatchObject({ name: 'VisibilityNotConfirmedError' });
        expect(sm.update).not.toHaveBeenCalled();
      });
    });
  });
});
