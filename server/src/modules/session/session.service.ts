import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Like, Between, FindOptionsWhere, DataSource } from 'typeorm';
import { Session, SessionStatus, SessionSettings } from './entities/session.entity';
import { Device } from '../device/entities/device.entity';
import { TherapistPhone } from '../therapist-phone/entities/therapist-phone.entity';
import { SessionActivityLogService } from '../session-activity-log/session-activity-log.service';
import { DeviceActivityLogService } from '../device-activity-log/device-activity-log.service';
import { SessionActivityEventType } from '../session-activity-log/entities/session-activity-log.entity';
import { DeviceActivityEventType } from '../device-activity-log/entities/device-activity-log.entity';
import { CreateSessionDto } from './dto/create-session.dto';
import { CompleteSessionDto } from './dto/complete-session.dto';
import { InterruptSessionDto } from './dto/interrupt-session.dto';
import { QuerySessionsDto } from './dto/query-sessions.dto';
import { PaginatedSessionsResponseDto } from './dto/paginated-sessions.response.dto';

@Injectable()
export class SessionService {
  constructor(
    @InjectRepository(Session)
    private readonly sessionRepository: Repository<Session>,
    @InjectRepository(Device)
    private readonly deviceRepository: Repository<Device>,
    @InjectRepository(TherapistPhone)
    private readonly therapistPhoneRepository: Repository<TherapistPhone>,
    private readonly dataSource: DataSource,
    private readonly activityLogService: SessionActivityLogService,
    private readonly deviceActivityLogService: DeviceActivityLogService,
  ) {}

  async create(createSessionDto: CreateSessionDto): Promise<Session> {
    // Use a transaction to ensure atomicity
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction('READ COMMITTED');

    try {
      // STEP 1: Find or auto-register Device
      let device = await queryRunner.manager.findOne(Device, {
        where: { deviceId: createSessionDto.deviceId },
        lock: { mode: 'pessimistic_write' },
      });

      let isNewDevice = false;
      if (!device) {
        // Auto-register device
        device = queryRunner.manager.create(Device, {
          deviceId: createSessionDto.deviceId,
          serialNumber: createSessionDto.serialNumber || createSessionDto.deviceId,
          deviceName: createSessionDto.deviceId, // Use deviceId as name if not provided
          firmwareVersion: createSessionDto.firmwareVersion,
          isActive: true,
          lastConnected: new Date(),
        });
        device = await queryRunner.manager.save(Device, device);
        isNewDevice = true;
      } else {
        // Update last connected timestamp
        device.lastConnected = new Date();
        await queryRunner.manager.save(Device, device);
      }

      // STEP 2: Find or auto-register TherapistPhone
      let therapistPhone = await queryRunner.manager.findOne(TherapistPhone, {
        where: { phoneNumber: createSessionDto.phoneUniqueId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!therapistPhone) {
        // Auto-register therapist phone
        therapistPhone = queryRunner.manager.create(TherapistPhone, {
          phoneNumber: createSessionDto.phoneUniqueId,
          displayName: createSessionDto.phoneModel || 'Unknown Phone',
        });
        therapistPhone = await queryRunner.manager.save(TherapistPhone, therapistPhone);
      }

      // STEP 3: Link device and therapist phone in junction table (if not already linked)
      const existingLink = await queryRunner.manager
        .createQueryBuilder()
        .select()
        .from('device_therapist_phones', 'dtp')
        .where('dtp.device_id = :deviceId', { deviceId: device.id })
        .andWhere('dtp.therapist_phone_id = :phoneId', { phoneId: therapistPhone.id })
        .getRawOne();

      if (!existingLink) {
        await queryRunner.manager
          .createQueryBuilder()
          .insert()
          .into('device_therapist_phones')
          .values({
            device_id: device.id,
            therapist_phone_id: therapistPhone.id,
          })
          .execute();
      }

      // STEP 4: Create session with database UUIDs
      const session = queryRunner.manager.create(Session, {
        deviceId: device.id,  // Database UUID
        therapistPhoneId: therapistPhone.id,  // Database UUID
        patientId: createSessionDto.patientId,
        initialSettings: createSessionDto.initialSettings,
        status: SessionStatus.IN_PROGRESS,
        sessionTimestamp: createSessionDto.sessionTimestamp 
          ? new Date(createSessionDto.sessionTimestamp)
          : new Date(),
      });

      const savedSession = await queryRunner.manager.save(Session, session);

      // Commit transaction - all operations succeed together
      await queryRunner.commitTransaction();

      // STEP 5: Create activity logs AFTER successful commit (outside transaction)
      try {
        if (isNewDevice) {
          await this.deviceActivityLogService.create(
            device.id,
            DeviceActivityEventType.DEVICE_REGISTERED,
            `Device ${device.deviceId} auto-registered via session creation`,
            {
              deviceId: device.deviceId,
              serialNumber: device.serialNumber,
              firmwareVersion: device.firmwareVersion,
              autoRegistered: true,
            },
          );
        }

        // Log device connection
        await this.deviceActivityLogService.create(
          device.id,
          DeviceActivityEventType.DEVICE_CONNECTED,
          `Device ${device.deviceId} connected for session`,
          {
            therapistPhoneId: therapistPhone.id,
            phoneModel: createSessionDto.phoneModel,
            batteryLevel: createSessionDto.batteryLevel,
            signalStrength: createSessionDto.signalStrength,
            connectionType: 'bluetooth',
            isNewDevice,
          },
        );

        // Log session start
        await this.activityLogService.create(
          savedSession.id,
          SessionActivityEventType.SESSION_STARTED,
          `Therapy session started`,
          {
            initialSettings: createSessionDto.initialSettings,
            deviceIdentifier: createSessionDto.deviceId,
            phoneIdentifier: createSessionDto.phoneUniqueId,
            patientId: createSessionDto.patientId,
            sessionId: savedSession.id,
          },
        );
      } catch (logError) {
        // Log errors but don't fail the session creation
        console.error('Failed to create activity logs:', logError);
      }

      return savedSession;
    } catch (error) {
      // Rollback transaction on any error
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      // Release query runner resources
      await queryRunner.release();
    }
  }

  async findAll(): Promise<Session[]> {
    return this.sessionRepository.find({
      relations: ['device', 'therapistPhone', 'patient'],
      order: { sessionTimestamp: 'DESC' },
    });
  }

  async findAllPaginated(query: QuerySessionsDto): Promise<PaginatedSessionsResponseDto> {
    const page = query.page || 1;
    const limit = query.limit || 10;
    const skip = (page - 1) * limit;

    // Build where clause
    const where: FindOptionsWhere<Session> = {};

    // Filter by status
    if (query.status) {
      where.status = query.status;
    }

    // Filter by device
    if (query.deviceId) {
      where.deviceId = query.deviceId;
    }

    // Filter by therapist phone
    if (query.therapistPhoneId) {
      where.therapistPhoneId = query.therapistPhoneId;
    }

    // Filter by patient
    if (query.patientId) {
      where.patientId = query.patientId;
    }

    // Filter by date range
    if (query.startDate && query.endDate) {
      where.sessionTimestamp = Between(
        new Date(query.startDate),
        new Date(query.endDate),
      );
    } else if (query.startDate) {
      where.sessionTimestamp = Between(
        new Date(query.startDate),
        new Date('2100-01-01'), // Far future date
      );
    } else if (query.endDate) {
      where.sessionTimestamp = Between(
        new Date('1970-01-01'), // Far past date
        new Date(query.endDate),
      );
    }

    // Create query builder for search functionality
    const queryBuilder = this.sessionRepository
      .createQueryBuilder('session')
      .leftJoinAndSelect('session.device', 'device')
      .leftJoinAndSelect('session.therapistPhone', 'therapistPhone')
      .leftJoinAndSelect('session.patient', 'patient')
      .orderBy('session.sessionTimestamp', 'DESC');

    // Apply filters from where clause
    if (query.status) {
      queryBuilder.andWhere('session.status = :status', { status: query.status });
    }
    if (query.deviceId) {
      queryBuilder.andWhere('session.deviceId = :deviceId', { deviceId: query.deviceId });
    }
    if (query.therapistPhoneId) {
      queryBuilder.andWhere('session.therapistPhoneId = :therapistPhoneId', { 
        therapistPhoneId: query.therapistPhoneId 
      });
    }
    if (query.patientId) {
      queryBuilder.andWhere('session.patientId = :patientId', { patientId: query.patientId });
    }
    if (query.startDate && query.endDate) {
      queryBuilder.andWhere('session.sessionTimestamp BETWEEN :startDate AND :endDate', {
        startDate: new Date(query.startDate),
        endDate: new Date(query.endDate),
      });
    } else if (query.startDate) {
      queryBuilder.andWhere('session.sessionTimestamp >= :startDate', {
        startDate: new Date(query.startDate),
      });
    } else if (query.endDate) {
      queryBuilder.andWhere('session.sessionTimestamp <= :endDate', {
        endDate: new Date(query.endDate),
      });
    }

    // Apply search filter (search in session ID, phone number, device name)
    // Note: Cast UUID to text for ILIKE comparison in PostgreSQL
    // ILIKE is case-insensitive version of LIKE
    if (query.search) {
      queryBuilder.andWhere(
        '(CAST(session.id AS TEXT) ILIKE :search OR device.deviceName ILIKE :search OR therapistPhone.phoneNumber ILIKE :search)',
        { search: `%${query.search}%` },
      );
    }

    // Get total count
    const totalItems = await queryBuilder.getCount();

    // Apply pagination
    const data = await queryBuilder
      .skip(skip)
      .take(limit)
      .getMany();

    // Calculate pagination metadata
    const totalPages = Math.ceil(totalItems / limit);
    const hasNextPage = page < totalPages;
    const hasPreviousPage = page > 1;

    return {
      data,
      meta: {
        currentPage: page,
        itemsPerPage: limit,
        totalItems,
        totalPages,
        hasNextPage,
        hasPreviousPage,
      },
    };
  }

  async findOne(id: string): Promise<Session> {
    const session = await this.sessionRepository.findOne({
      where: { id },
      relations: ['device', 'therapistPhone', 'patient', 'activityLogs'],
    });

    if (!session) {
      throw new NotFoundException(`Session with ID ${id} not found`);
    }

    // ALWAYS compute finalSettings from activity logs (real-time)
    // This ensures stimulus cards show current values even during active sessions
    session.finalSettings = await this.computeFinalSettings(id, session.initialSettings);

    return session;
  }

  async complete(id: string, completeDto: CompleteSessionDto): Promise<Session> {
    const session = await this.findOne(id);

    // Compute final settings from activity logs
    const finalSettings = await this.computeFinalSettings(id, session.initialSettings);

    // Update session
    session.status = SessionStatus.COMPLETED;
    session.duration = completeDto.duration;
    session.finalSettings = finalSettings;

    const updatedSession = await this.sessionRepository.save(session);

    // Create SESSION_COMPLETED log
    await this.activityLogService.create(
      id,
      SessionActivityEventType.SESSION_COMPLETED,
      `Therapy session completed successfully`,
      {
        duration: completeDto.duration,
        finalSettings,
        sessionId: id,
      },
      completeDto.message,
    );

    return updatedSession;
  }

  async interrupt(id: string, interruptDto: InterruptSessionDto): Promise<Session> {
    const session = await this.findOne(id);

    // Compute final settings from activity logs
    const finalSettings = await this.computeFinalSettings(id, session.initialSettings);

    // Update session
    session.status = SessionStatus.INTERRUPTED;
    session.duration = interruptDto.duration;
    session.finalSettings = finalSettings;

    const updatedSession = await this.sessionRepository.save(session);

    // Create SESSION_INTERRUPTED log
    await this.activityLogService.create(
      id,
      SessionActivityEventType.SESSION_INTERRUPTED,
      `Therapy session was interrupted`,
      {
        duration: interruptDto.duration,
        reason: interruptDto.reason,
        finalSettings,
        sessionId: id,
      },
      interruptDto.message,
    );

    return updatedSession;
  }

  async pause(id: string, message?: string): Promise<Session> {
    const session = await this.findOne(id);

    session.status = SessionStatus.PAUSED;
    const updatedSession = await this.sessionRepository.save(session);

    // Create SESSION_PAUSED log
    await this.activityLogService.create(
      id,
      SessionActivityEventType.SESSION_PAUSED,
      `Therapy session paused`,
      { sessionId: id },
      message,
    );

    return updatedSession;
  }

  async resume(id: string, message?: string): Promise<Session> {
    const session = await this.findOne(id);

    session.status = SessionStatus.IN_PROGRESS;
    const updatedSession = await this.sessionRepository.save(session);

    // Create SESSION_RESUMED log
    await this.activityLogService.create(
      id,
      SessionActivityEventType.SESSION_RESUMED,
      `Therapy session resumed`,
      { sessionId: id },
      message,
    );

    return updatedSession;
  }

  async restart(id: string, message?: string): Promise<Session> {
    const session = await this.findOne(id);

    // Session stays IN_PROGRESS, no status change needed
    // Just log the restart event - mobile app will reset timer on their end

    // Create SESSION_RESTARTED log
    await this.activityLogService.create(
      id,
      SessionActivityEventType.SESSION_RESTARTED,
      `Session timer restarted`,
      { sessionId: id },
      message,
    );

    return session;
  }

  async remove(id: string): Promise<void> {
    const session = await this.findOne(id);
    await this.sessionRepository.remove(session);
  }

  async getActivityLogs(id: string) {
    await this.findOne(id); // Verify session exists
    return this.activityLogService.findBySession(id);
  }

  private async computeFinalSettings(
    sessionId: string,
    initialSettings: SessionSettings,
  ): Promise<SessionSettings> {
    // Get all SETTINGS_CHANGED logs
    const settingsChanges = await this.activityLogService.findSettingsChanges(sessionId);

    // Start with initial settings
    const finalSettings: SessionSettings = JSON.parse(JSON.stringify(initialSettings));

    // Apply each change
    for (const log of settingsChanges) {
      // Check if it's multiple changes format
      if (log.metadata?.changes && Array.isArray(log.metadata.changes)) {
        // Apply all changes from the array
        for (const change of log.metadata.changes) {
          if (change.settingPath && change.newValue !== undefined) {
            this.setNestedValue(finalSettings, change.settingPath, change.newValue);
          }
        }
      } else if (log.metadata?.settingPath && log.metadata?.newValue !== undefined) {
        // Legacy single change format
        this.setNestedValue(finalSettings, log.metadata.settingPath, log.metadata.newValue);
      }
    }

    return finalSettings;
  }

  private setNestedValue(obj: any, path: string, value: any): void {
    const keys = path.split('.');
    let current = obj;

    for (let i = 0; i < keys.length - 1; i++) {
      if (!current[keys[i]]) {
        current[keys[i]] = {};
      }
      current = current[keys[i]];
    }

    current[keys[keys.length - 1]] = value;
  }

  private getNestedValue(obj: any, path: string): any {
    if (!obj) return undefined;
    
    const keys = path.split('.');
    let current = obj;

    for (const key of keys) {
      if (current === undefined || current === null) {
        return undefined;
      }
      current = current[key];
    }

    return current;
  }

  /**
   * Convert setting path to human-readable display name
   * Example: "vibration.intensity" → "Intensity"
   */
  private formatSettingName(settingPath: string): string {
    const parts = settingPath.split('.');
    // Only return the property name (not the stimulus type)
    const propertyName = parts[parts.length - 1];
    return propertyName.charAt(0).toUpperCase() + propertyName.slice(1);
  }

  /**
   * Format value for display
   */
  private formatValue(value: any): string {
    if (value === null || value === undefined) {
      return 'N/A';
    }
    if (typeof value === 'boolean') {
      return value ? 'On' : 'Off';
    }
    if (typeof value === 'number') {
      return value.toString();
    }
    if (typeof value === 'string') {
      // If it's a hex color, keep as is
      if (value.startsWith('#')) {
        return value;
      }
      // Capitalize first letter of strings and replace dashes/underscores
      return value
        .replace(/-/g, ' ')
        .replace(/_/g, ' ')
        .split(' ')
        .map(word => word.charAt(0).toUpperCase() + word.slice(1))
        .join(' ');
    }
    return String(value);
  }

  /**
   * Smart activity log creation - auto-fills missing fields for SETTINGS_CHANGED events
   * Supports both single change and multiple changes format
   */
  async createActivityLogSmart(sessionId: string, dto: any): Promise<any> {
    let description = dto.description;
    let metadata = dto.metadata || {};

    // Auto-generate for SETTINGS_CHANGED if missing fields
    if (dto.eventType === SessionActivityEventType.SETTINGS_CHANGED) {
      const session = await this.findOne(sessionId);
      const settingsChanges = await this.activityLogService.findSettingsChanges(sessionId);

      // Check if multiple changes format (with changes array)
      if (metadata.changes && Array.isArray(metadata.changes)) {
        // Process multiple changes
        const processedChanges: Array<{ settingPath: string; oldValue: any; newValue: any }> = [];

        for (const change of metadata.changes) {
          const { settingPath, newValue } = change;
          let { oldValue } = change;

          if (settingPath && newValue !== undefined) {
            // Auto-fill oldValue if missing
            if (oldValue === undefined) {
              // Try to get from most recent activity log first
              const lastChange = settingsChanges.find(
                log => log.metadata?.settingPath === settingPath || 
                       log.metadata?.changes?.some((c: any) => c.settingPath === settingPath)
              );

              if (lastChange) {
                // Check if it's from a changes array
                if (lastChange.metadata?.changes) {
                  const prevChange = lastChange.metadata.changes.find(
                    (c: any) => c.settingPath === settingPath
                  );
                  oldValue = prevChange?.newValue;
                } else if (lastChange.metadata?.settingPath === settingPath) {
                  oldValue = lastChange.metadata.newValue;
                }
              }

              // Fallback to initialSettings
              if (oldValue === undefined) {
                oldValue = this.getNestedValue(session.initialSettings, settingPath);
              }
            }

            processedChanges.push({ settingPath, oldValue, newValue });
          }
        }

        metadata.changes = processedChanges;

        // Generate comprehensive description if missing
        if (!description) {
          if (processedChanges.length === 1) {
            const change = processedChanges[0];
            const displayName = this.formatSettingName(change.settingPath);
            const oldDisplay = this.formatValue(change.oldValue);
            const newDisplay = this.formatValue(change.newValue);
            description = `${displayName} changed from ${oldDisplay} to ${newDisplay}`;
          } else {
            // Group changes by stimulus type
            const vibrationChanges = processedChanges.filter(c => c.settingPath.startsWith('vibration.'));
            const audioChanges = processedChanges.filter(c => c.settingPath.startsWith('audio.'));
            const visualChanges = processedChanges.filter(c => c.settingPath.startsWith('visual.'));
            const speedChanges = processedChanges.filter(c => c.settingPath.startsWith('speed.'));

            const descriptionParts: string[] = [];

            const formatChanges = (changes: typeof processedChanges) =>
              changes.map(c => {
                const name = this.formatSettingName(c.settingPath);
                const oldVal = this.formatValue(c.oldValue);
                const newVal = this.formatValue(c.newValue);
                if (oldVal === newVal) return null;
                return `  ${name}: ${oldVal} → ${newVal}`;
              }).filter(Boolean).join('\n');

            if (vibrationChanges.length > 0) {
              const changes = formatChanges(vibrationChanges);
              if (changes) descriptionParts.push(`Vibration:\n${changes}`);
            }

            if (audioChanges.length > 0) {
              const changes = formatChanges(audioChanges);
              if (changes) descriptionParts.push(`Audio:\n${changes}`);
            }

            if (visualChanges.length > 0) {
              const changes = formatChanges(visualChanges);
              if (changes) descriptionParts.push(`Visual:\n${changes}`);
            }

            if (speedChanges.length > 0) {
              const changes = formatChanges(speedChanges);
              if (changes) descriptionParts.push(`Speed:\n${changes}`);
            }

            // Don't add title here - it's already in the UI as event title
            description = descriptionParts.length > 0
              ? descriptionParts.join('\n\n')
              : 'Stimuli configuration updated';
          }
        }
      } else if (metadata.settingPath && metadata.newValue !== undefined) {
        // Single change format (legacy support)
        const settingPath = metadata.settingPath;
        const newValue = metadata.newValue;

        // Get oldValue if missing
        if (metadata.oldValue === undefined) {
          // Try to get from most recent activity log first
          const lastChange = settingsChanges.find(
            log => log.metadata?.settingPath === settingPath
          );

          if (lastChange && lastChange.metadata?.newValue !== undefined) {
            metadata.oldValue = lastChange.metadata.newValue;
          } else {
            // Fallback to initialSettings
            metadata.oldValue = this.getNestedValue(session.initialSettings, settingPath);
          }
        }

        // Generate description if missing
        if (!description) {
          const displayName = this.formatSettingName(settingPath);
          const oldDisplay = this.formatValue(metadata.oldValue);
          const newDisplay = this.formatValue(newValue);
          description = `${displayName} changed from ${oldDisplay} to ${newDisplay}`;
        }
      }
    }

    // Create activity log with completed data
    return this.activityLogService.create(
      sessionId,
      dto.eventType,
      description || 'Activity logged',
      metadata,
      dto.message,
    );
  }
}
