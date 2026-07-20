import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, Repository } from 'typeorm';
import { Patient } from './entities/patient.entity';
import { CreatePatientDto } from './dto/create-patient.dto';
import { UpdatePatientDto } from './dto/update-patient.dto';
import { TherapistPhone } from '../therapist-phone/entities/therapist-phone.entity';

@Injectable()
export class PatientService {
  constructor(
    @InjectRepository(Patient)
    private readonly patientRepository: Repository<Patient>,
    @InjectRepository(TherapistPhone)
    private readonly therapistPhoneRepository: Repository<TherapistPhone>,
  ) {}

  async create(createPatientDto: CreatePatientDto): Promise<Patient> {
    // Name uniqueness is scoped per therapist phone — two different phones may each
    // have a configuration called "Relax" without conflicting with each other.
    if (createPatientDto.therapistPhoneUniqueId) {
      const therapistPhone = await this.therapistPhoneRepository.findOne({
        where: { phoneNumber: createPatientDto.therapistPhoneUniqueId },
      });
      if (therapistPhone) {
        const existing = await this.patientRepository.findOne({
          where: { name: createPatientDto.name, therapistPhoneId: therapistPhone.id },
        });
        if (existing) {
          throw new ConflictException(`A configuration with the name "${createPatientDto.name}" already exists`);
        }
      }
      // Phone not registered yet → no configs for it can exist → no conflict
    } else {
      // No phone supplied — check among unassigned configurations only
      const existing = await this.patientRepository.findOne({
        where: { name: createPatientDto.name, therapistPhoneId: IsNull() },
      });
      if (existing) {
        throw new ConflictException(`A configuration with the name "${createPatientDto.name}" already exists`);
      }
    }

    // Generate unique patient code
    const patientCode = await this.generatePatientCode();
    
    const patient = new Patient();
    patient.patientCode = patientCode;
    patient.name = createPatientDto.name;
    patient.tags = createPatientDto.tags || [];
    if (createPatientDto.notes) {
      patient.notes = createPatientDto.notes;
    }
    patient.status = createPatientDto.status || 'active';

    // Resolve therapist phone by natural ID / phone number (similar to SessionService)
    if (createPatientDto.therapistPhoneUniqueId) {
      let therapistPhone = await this.therapistPhoneRepository.findOne({
        where: { phoneNumber: createPatientDto.therapistPhoneUniqueId },
      });

      if (!therapistPhone) {
        therapistPhone = this.therapistPhoneRepository.create({
          phoneNumber: createPatientDto.therapistPhoneUniqueId,
          displayName: createPatientDto.therapistPhoneUniqueId,
        });
        therapistPhone = await this.therapistPhoneRepository.save(therapistPhone);
      }

      patient.therapistPhoneId = therapistPhone.id;
    }

    if (createPatientDto.sessionSettings) {
      patient.preferredSettings = createPatientDto.sessionSettings;
    }

    return this.patientRepository.save(patient);
  }

  private async generatePatientCode(): Promise<string> {
    const maxRetries = 10;
    let attempt = 0;
    
    while (attempt < maxRetries) {
      try {
        // Get the count of existing patients to generate sequential code
        const count = await this.patientRepository.count();
        const nextNumber = count + 1 + attempt; // Add attempt to handle concurrent requests
        
        // Format as PAT-0001, PAT-0002, etc.
        const code = `PAT-${nextNumber.toString().padStart(4, '0')}`;
        
        // Check if code already exists (edge case for concurrent requests)
        const existing = await this.patientRepository.findOne({
          where: { patientCode: code },
        });
        
        if (!existing) {
          return code;
        }
        
        attempt++;
      } catch (error) {
        console.error('Error generating patient code:', error);
        attempt++;
        
        // Wait briefly before retry to avoid hammering the database
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    
    // Fallback: use timestamp-based code if all retries fail
    const timestamp = Date.now();
    return `PAT-${timestamp.toString().slice(-8)}`;
  }

  async findAll(): Promise<Patient[]> {
    return this.patientRepository.find({
      order: { createdAt: 'DESC' },
    });
  }

  async findByTherapistPhone(therapistPhoneId: string): Promise<Patient[]> {
    return this.patientRepository.find({
      where: { therapistPhoneId },
      order: { createdAt: 'DESC' },
    });
  }

  async findByTherapistPhoneUniqueId(therapistPhoneUniqueId: string): Promise<Patient[]> {
    const therapistPhone = await this.therapistPhoneRepository.findOne({
      where: { phoneNumber: therapistPhoneUniqueId },
    });

    if (!therapistPhone) {
      return [];
    }

    return this.findByTherapistPhone(therapistPhone.id);
  }

  async findOne(id: string): Promise<Patient> {
    const patient = await this.patientRepository.findOne({
      where: { id },
      relations: ['sessions'],
    });

    if (!patient) {
      throw new NotFoundException(`Configuration with ID ${id} not found`);
    }

    return patient;
  }

  async update(id: string, updatePatientDto: UpdatePatientDto): Promise<Patient> {
    const patient = await this.findOne(id);

    // If the name is changing, ensure it remains unique within the same therapist phone scope
    if (updatePatientDto.name && updatePatientDto.name !== patient.name) {
      const phoneId = patient.therapistPhoneId;
      const duplicate = phoneId
        ? await this.patientRepository.findOne({
            where: { name: updatePatientDto.name, therapistPhoneId: phoneId, id: Not(id) },
          })
        : await this.patientRepository.findOne({
            where: { name: updatePatientDto.name, therapistPhoneId: IsNull(), id: Not(id) },
          });
      if (duplicate) {
        throw new ConflictException(`A configuration with the name "${updatePatientDto.name}" already exists`);
      }
    }

    // Destructure fields that need special handling so they don't get blindly
    // assigned to the entity (they are DTO-only fields with no matching @Column)
    const { sessionSettings, preferredSettings, therapistPhoneUniqueId, ...scalarFields } = updatePatientDto;

    // Assign plain scalar columns: name, tags, notes, status
    Object.assign(patient, scalarFields);

    // Resolve therapistPhoneUniqueId → database UUID, same pattern as create()
    if (therapistPhoneUniqueId) {
      let therapistPhone = await this.therapistPhoneRepository.findOne({
        where: { phoneNumber: therapistPhoneUniqueId },
      });
      if (!therapistPhone) {
        therapistPhone = this.therapistPhoneRepository.create({
          phoneNumber: therapistPhoneUniqueId,
          displayName: therapistPhoneUniqueId,
        });
        therapistPhone = await this.therapistPhoneRepository.save(therapistPhone);
      }
      patient.therapistPhoneId = therapistPhone.id;
    }

    // Both `sessionSettings` (create-endpoint field name) and `preferredSettings`
    // (update-endpoint field name) map to the same `preferred_settings` column.
    // sessionSettings takes precedence if both are supplied.
    const incomingSettings = sessionSettings ?? preferredSettings;
    if (incomingSettings !== undefined) {
      patient.preferredSettings = incomingSettings;
    }

    return this.patientRepository.save(patient);
  }

  async remove(id: string): Promise<void> {
    const patient = await this.findOne(id);
    await this.patientRepository.remove(patient);
  }

  async getSessions(id: string) {
    const patient = await this.findOne(id);
    return patient.sessions;
  }
}
