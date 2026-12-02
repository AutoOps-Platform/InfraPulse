import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { AiopsIncidentsController } from './controllers/aiops-incidents.controller.js';
import { AiopsIncidentsRepository } from './repositories/aiops-incidents.repository.js';
import { AiopsIncidentsService } from './services/aiops-incidents.service.js';

@Module({
  imports: [AuditModule],
  controllers: [AiopsIncidentsController],
  providers: [AiopsIncidentsRepository, AiopsIncidentsService],
  exports: [AiopsIncidentsService],
})
export class AiopsIncidentsModule {}
