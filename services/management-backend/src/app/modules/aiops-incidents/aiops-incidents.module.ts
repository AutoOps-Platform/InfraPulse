import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { AiopsIncidentsController } from './controllers/aiops-incidents.controller.js';
import { AiopsIncidentsRepository } from './repositories/aiops-incidents.repository.js';
import { AiopsIncidentsService } from './services/aiops-incidents.service.js';
import { AiopsProxyService } from './services/aiops-proxy.service.js';
import { AiopsRemediationService } from './services/aiops-remediation.service.js';
import { AiopsSettingsService } from './services/aiops-settings.service.js';

@Module({
  imports: [AuditModule],
  controllers: [AiopsIncidentsController],
  providers: [
    AiopsIncidentsRepository,
    AiopsRemediationService,
    AiopsIncidentsService,
    AiopsProxyService,
    AiopsSettingsService,
  ],
  exports: [
    AiopsIncidentsService,
    AiopsProxyService,
    AiopsRemediationService,
    AiopsSettingsService,
  ],
})
export class AiopsIncidentsModule {}
